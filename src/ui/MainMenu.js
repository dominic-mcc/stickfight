import { h, clamp01, setStroked } from './dom.js';

/**
 * The front door.
 *
 * The game used to drop you straight into wave one with no title, no settings
 * and no explanation of what winning even means — so a first-time player met a
 * monster before they knew the run had an end or that crates drop medkits.
 *
 * Three panels behind one screen: PLAY is always the loudest thing on it,
 * because a menu that makes you hunt for the start button has failed. The
 * engine keeps its last rendered frame behind the scrim rather than showing
 * black: the arena is the best advertisement the game has.
 *
 * Audio settings share PauseMenu's storage key on purpose — changing the music
 * volume here and finding it reverted mid-run would be its own small betrayal.
 */

const STORE_KEY = 'stickfight.audio.v1';
const QUALITY_KEY = 'stickfight.quality.v1';

const SLIDERS = [
  ['masterGain', 'master', 80],
  ['musicGain', 'music', 42],
  ['sfxGain', 'effects', 90],
  ['voiceGain', 'voices', 95],
];

const CONTROLS = [
  ['move', ['W', 'A', 'S', 'D'], ['LS']],
  ['look around', ['MOUSE', '/', '↑', '↓', '←', '→'], ['RS']],
  ['swing', ['LMB', '/', 'J'], ['X']],
  ['heavy swing', ['RMB', '/', 'K'], ['Y']],
  ['dodge', ['SPACE'], ['B']],
  ['sprint', ['SHIFT'], ['L3']],
  ['pause', ['ESC', '/', 'P'], ['START']],
];

const BRIEFING = [
  ['THE RUN', 'Ten waves. Survive them and Sir Clangworth the Enormous turns up, which is the whole point. Beat him and you win — then you can keep going into endless waves if you want.'],
  ['THE STICK', 'Light swings chain into a combo. Heavy swings hit far harder and break through armour. Dodge cancels almost anything, so use it when you panic.'],
  ['THE SCENERY', 'Every crate, barrel and hay bale can be smashed, and about half of them drop a medkit. Hit them when you are hurt — a red beam of light means one is waiting.'],
  ['THE MONSTERS', 'They telegraph before they commit. The wind-up is your cue to move, not your cue to keep swinging.'],
];

export class MainMenu {
  #root; #panel; #tabs = []; #views = {};
  #rows = [];
  #onStart; #ctx = null;
  #visible = false;
  #view = 'briefing';

  constructor(parent, { onStart }) {
    this.#onStart = onStart;

    this.#root = h(`
      <div class="mm" aria-hidden="true">
        <div class="mm-scrim"></div>
        <div class="mm-panel" role="dialog" aria-label="Main menu">
          <div class="mm-head">
            <div class="mm-t stk" data-text="STICK FIGHT">STICK <em>FIGHT</em></div>
            <div class="mm-sub cap">a very serious game about a very silly stick</div>
          </div>

          <button class="btn mm-play" type="button" data-a="start"><span>Start</span></button>

          <div class="mm-tabs" role="tablist">
            <button class="mm-tab on" type="button" data-v="briefing" role="tab">How to play</button>
            <button class="mm-tab" type="button" data-v="controls" role="tab">Controls</button>
            <button class="mm-tab" type="button" data-v="settings" role="tab">Settings</button>
            <button class="mm-tab" type="button" data-v="about" role="tab">About</button>
          </div>

          <div class="mm-body">
            <div class="mm-view" data-v="briefing">
              ${BRIEFING.map(([k, t]) => `
                <div class="mm-brief">
                  <div class="mm-brief-k cap">${k}</div>
                  <p class="mm-brief-t">${t}</p>
                </div>`).join('')}
            </div>

            <div class="mm-view" data-v="controls" hidden>
              <div class="mm-ctrls">
                ${CONTROLS.map(([label, keys, pad]) => `
                  <div class="mm-ctrl">
                    <span class="mm-keys">${keys.map((k) => (k === '/'
                      ? '<span class="key-or">/</span>'
                      : `<kbd class="key">${k}</kbd>`)).join('')}</span>
                    <span class="mm-ctrl-l cap">${label}</span>
                    <span class="mm-pad">${pad.map((k) => `<kbd class="key pad">${k}</kbd>`).join('')}</span>
                  </div>`).join('')}
              </div>
              <p class="mm-note cap">gamepad supported · click the arena once to capture the mouse · arrow keys turn the camera if you would rather not use one</p>
            </div>

            <div class="mm-view" data-v="settings" hidden>
              <div class="mm-sec cap">audio</div>
              ${SLIDERS.map(([k, label, def]) => `
                <div class="row" data-k="${k}">
                  <span class="cap">${label}</span>
                  <input type="range" min="0" max="100" step="1" value="${def}" aria-label="${label} volume">
                  <output>${def}%</output>
                </div>`).join('')}
              <div class="mm-sec cap">graphics</div>
              <div class="mm-quality" role="radiogroup" aria-label="Quality">
                ${['low', 'medium', 'high'].map((q) => `
                  <button class="mm-q" type="button" data-q="${q}" role="radio" aria-checked="false">${q}</button>`).join('')}
              </div>
              <p class="mm-note cap">quality adapts automatically while you play; this sets the starting point</p>
            </div>

            <div class="mm-view" data-v="about" hidden>
              <div class="mm-about">
                <p class="mm-brief-t">Built in Three.js. The character arrived as a rigged model with
                no animation at all — every pose in the game, from the idle breath to the death
                pratfall, is generated in code. So are the monsters, the arena, and every sound
                you hear.</p>
                <div class="credit mm-credit">
                  <div class="credit-by cap">created by <b>Noureddine Haouari</b></div>
                  <a class="credit-link cap" href="https://GPT4AR.com" target="_blank" rel="noopener noreferrer">
                    learn more about AI through <b>GPT4AR.com</b>
                  </a>
                </div>
              </div>
            </div>
          </div>

          <div class="mm-foot cap">press <b>ENTER</b> or click start to begin</div>
        </div>
      </div>`);

    this.#panel = this.#root.querySelector('.mm-panel');
    this.#root.querySelector('[data-a="start"]').addEventListener('click', () => this.start());

    for (const t of this.#root.querySelectorAll('.mm-tab')) {
      this.#tabs.push(t);
      t.addEventListener('click', () => this.#show(t.dataset.v));
    }
    for (const v of this.#root.querySelectorAll('.mm-view')) this.#views[v.dataset.v] = v;

    parent.appendChild(this.#root);
  }

  get visible() { return this.#visible; }

  bind(ctx) {
    this.#ctx = ctx;
    const cfg = ctx.config?.audio ?? {};

    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch { saved = null; }

    for (const row of this.#root.querySelectorAll('.row[data-k]')) {
      const key = row.dataset.k;
      const input = row.querySelector('input');
      const out = row.querySelector('output');
      const rec = { key, input, out };
      this.#rows.push(rec);
      // A stored value only wins if it is actually a number; a blob written
      // before `voices` existed must not reset the others to undefined.
      if (saved && typeof saved[key] === 'number') cfg[key] = clamp01(saved[key]);
      input.value = String(Math.round((cfg[key] ?? 0.8) * 100));
      this.#apply(rec, false);
      input.addEventListener('input', () => this.#apply(rec, true));
    }

    let q = 'high';
    try { q = localStorage.getItem(QUALITY_KEY) || 'high'; } catch { /* private mode */ }
    for (const btn of this.#root.querySelectorAll('.mm-q')) {
      btn.addEventListener('click', () => this.#setQuality(btn.dataset.q, true));
    }
    this.#setQuality(q, false);
  }

  #setQuality(q, persist) {
    for (const btn of this.#root.querySelectorAll('.mm-q')) {
      const on = btn.dataset.q === q;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-checked', String(on));
    }
    this.#ctx?.get?.('render')?.setQuality?.(q);
    if (persist) { try { localStorage.setItem(QUALITY_KEY, q); } catch { /* private mode */ } }
  }

  #apply(row, persist) {
    const v = clamp01(Number(row.input.value) / 100);
    row.input.style.setProperty('--p', v);
    row.out.textContent = `${Math.round(v * 100)}%`;

    const ctx = this.#ctx;
    if (!ctx) return;
    const cfg = ctx.config?.audio;
    if (cfg) cfg[row.key] = v;

    const audio = ctx.get?.('audio');
    if (row.key === 'masterGain') audio?.setMasterVolume?.(v);
    else if (row.key === 'musicGain') audio?.setMusicVolume?.(v);
    else if (row.key === 'sfxGain') audio?.setSfxVolume?.(v);
    else if (row.key === 'voiceGain') audio?.setVoiceVolume?.(v);

    if (persist) {
      const outv = {};
      for (const r of this.#rows) outv[r.key] = clamp01(Number(r.input.value) / 100);
      try { localStorage.setItem(STORE_KEY, JSON.stringify(outv)); } catch { /* private mode */ }
    }
  }

  #show(view) {
    this.#view = view;
    for (const t of this.#tabs) t.classList.toggle('on', t.dataset.v === view);
    for (const k in this.#views) this.#views[k].hidden = k !== view;
  }

  show() {
    if (this.#visible) return;
    this.#visible = true;
    this.#root.classList.add('on');
    this.#root.setAttribute('aria-hidden', 'false');
    setStroked(this.#root.querySelector('.mm-t'), 'STICK FIGHT');
    this.#root.animate([{ opacity: 0 }, { opacity: 1 }],
      { duration: 460, easing: 'ease-out', fill: 'forwards' });
    setTimeout(() => this.#root.querySelector('[data-a="start"]')?.focus({ preventScroll: true }), 420);
  }

  hide() {
    if (!this.#visible) return;
    this.#visible = false;
    this.#root.setAttribute('aria-hidden', 'true');
    this.#root.animate([{ opacity: 1 }, { opacity: 0 }],
      { duration: 260, easing: 'ease-in', fill: 'forwards' })
      .onfinish = () => this.#root.classList.remove('on');
  }

  /** Public so Enter can trigger it from the UI's key handler. */
  start() {
    if (!this.#visible) return;
    this.hide();
    this.#onStart?.();
  }

  dispose() { this.#root.remove(); }
}
