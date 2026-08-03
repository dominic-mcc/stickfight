import { h, clamp01 } from './dom.js';

const STORE_KEY = 'stickfight.audio.v1';

/**
 * Pause overlay with a live audio mixer.
 *
 * The sliders write straight into `Config.audio` — the shared tuning object —
 * and then *ask* the audio subsystem to re-read, rather than reaching into its
 * graph. Audio exposes setters for master and music; SFX has no setter yet, so
 * the config write is the contract and the bus nudge is a guarded best-effort
 * that vanishes cleanly if the field ever moves.
 *
 * Settings persist to localStorage and are re-applied before audio boots (its
 * graph is built lazily on the first user gesture), so a chosen mix survives a
 * reload without any cooperation from another subsystem.
 */
export class PauseMenu {
  #root; #ctx = null;
  #rows = [];
  #onResume; #onRestart;
  #visible = false;

  constructor(parent, { onResume, onRestart }) {
    this.#onResume = onResume;
    this.#onRestart = onRestart;

    this.#root = h(`
      <div class="ov pz l-pause lay">
        <div class="ov-scrim"></div>
        <div class="panel">
          <div class="pz-panel">
            <div class="pz-t stk" data-text="PAUSED">PAUSED</div>
            <div class="cap">the monsters are also waiting</div>
            <div class="pz-sec cap">audio</div>
            <div class="row" data-k="masterGain">
              <span class="cap">master</span>
              <input type="range" min="0" max="100" step="1" value="80" aria-label="master volume">
              <output>80%</output>
            </div>
            <div class="row" data-k="musicGain">
              <span class="cap">music</span>
              <input type="range" min="0" max="100" step="1" value="42" aria-label="music volume">
              <output>42%</output>
            </div>
            <div class="row" data-k="sfxGain">
              <span class="cap">effects</span>
              <input type="range" min="0" max="100" step="1" value="90" aria-label="effects volume">
              <output>90%</output>
            </div>
            <div class="row" data-k="voiceGain">
              <span class="cap">voices</span>
              <input type="range" min="0" max="100" step="1" value="95" aria-label="voice volume">
              <output>95%</output>
            </div>
            <div class="pz-btns">
              <button class="btn" type="button" data-a="resume"><span>Resume</span></button>
              <button class="btn ghost" type="button" data-a="restart"><span>Restart run</span></button>
            </div>
            <div class="credit pz-credit">
              <div class="credit-by cap">created by <b>Noureddine Haouari</b></div>
              <!-- The one interactive element outside the button row, so it opts
                   back into pointer events explicitly (#ui-root is none). -->
              <a class="credit-link cap" href="https://GPT4AR.com" target="_blank" rel="noopener noreferrer">
                learn more about AI through <b>GPT4AR.com</b>
              </a>
            </div>
            <!-- Both schemes are listed, because the menu is the one screen where
                 the player has no way to discover the binding by experimenting. -->
            <div class="pz-hint cap"><b>ESC</b> / <b>P</b> / <b>START</b> to resume &nbsp;&middot;&nbsp; click the arena to recapture the mouse</div>
          </div>
        </div>
      </div>`);
    parent.appendChild(this.#root);

    for (const row of this.#root.querySelectorAll('.row')) {
      const key = row.dataset.k;
      const input = row.querySelector('input');
      const out = row.querySelector('output');
      const entry = { key, input, out };
      this.#rows.push(entry);
      input.addEventListener('input', () => this.#apply(entry, true));
    }

    this.#root.querySelector('[data-a="resume"]').addEventListener('click', () => this.#onResume?.());
    this.#root.querySelector('[data-a="restart"]').addEventListener('click', () => this.#onRestart?.());
  }

  get visible() { return this.#visible; }

  /** Called once from UISystem.init, with the live engine context. */
  bind(ctx) {
    this.#ctx = ctx;
    const cfg = ctx?.config?.audio;
    if (!cfg) return;

    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch { saved = null; }

    for (const r of this.#rows) {
      if (saved && typeof saved[r.key] === 'number') cfg[r.key] = clamp01(saved[r.key]);
      r.input.value = String(Math.round((cfg[r.key] ?? 0.8) * 100));
      this.#apply(r, false);
    }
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
    else if (row.key === 'voiceGain') {
      if (audio?.setVoiceVolume) audio.setVoiceVolume(v);
      else if (audio?.voiceBus?.gain && audio.ac) {
        audio.voiceBus.gain.setTargetAtTime(v, audio.ac.currentTime, 0.05);
      }
    }
    else if (row.key === 'sfxGain') {
      if (audio?.setSfxVolume) audio.setSfxVolume(v);
      else if (audio?.sfxBus?.gain && audio.ac) {
        // No setter published yet — ramp rather than jump so a dragged slider
        // doesn't click, and bail silently if the graph isn't built.
        audio.sfxBus.gain.setTargetAtTime(v, audio.ac.currentTime, 0.05);
      }
    }

    if (persist) {
      const out = {};
      for (const r of this.#rows) out[r.key] = clamp01(Number(r.input.value) / 100);
      try { localStorage.setItem(STORE_KEY, JSON.stringify(out)); } catch { /* private mode */ }
    }
  }

  show() {
    if (this.#visible) return;
    this.#visible = true;
    this.#root.classList.add('on');
    if (document.pointerLockElement) document.exitPointerLock?.();
  }

  hide() {
    if (!this.#visible) return;
    this.#visible = false;
    this.#root.classList.remove('on');
  }

  dispose() { this.#root.remove(); this.#rows.length = 0; }
}
