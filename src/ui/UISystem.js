import { EV } from '../core/events.js';
import { UI_EV } from './uiEvents.js';
import { CSS } from './css.js';
import { h, clamp01, damp, setOpacity, oneShot, fire } from './dom.js';

import { LoadingScreen } from './LoadingScreen.js';
import { HealthBar } from './HealthBar.js';
import { ComboMeter } from './ComboMeter.js';
import { DamageNumbers } from './DamageNumbers.js';
import { WaveBanner } from './WaveBanner.js';
import { GameOverScreen } from './GameOverScreen.js';
import { ControlHints } from './ControlHints.js';
import { Reticle } from './Reticle.js';
import { HurtCompass } from './HurtCompass.js';
import { PauseMenu } from './PauseMenu.js';
import { BossBar } from './BossBar.js';
import { VictoryScreen } from './VictoryScreen.js';
import { MainMenu } from './MainMenu.js';

const DEATH_DELAY = 1.15;     // let the death animation land before the verdict

/**
 * The HUD.
 *
 * Split across two lifecycle hooks on purpose. `update` handles state the UI
 * owns (health, combo, hints, timers); `lateUpdate` handles anything that
 * projects world space to screen space — damage numbers and the target
 * marker — because `camera` runs in `lateUpdate` immediately before us, and
 * projecting against last frame's view matrix is exactly how HUD markers end up
 * swimming a frame behind the thing they're pinned to.
 *
 * All UI motion runs on `clock.unscaledDt`. Hitstop freezes the world for up to
 * 160ms and the HUD must keep breathing through it — a frozen health bar reads
 * as a dropped frame, while a damage number popping *during* the freeze is
 * exactly what sells the hit.
 *
 * The loading screen is mounted from the constructor, not `init`, because the
 * engine loads every asset before it calls us; by `init` the boot is over.
 */
export class UISystem {
  static name = 'ui';

  /**
   * Public: the screen band the HUD has claimed for a transient announcement,
   * or null. `{ top, bottom }` are normalised viewport Y. Read it with
   * `ctx.get('ui').announceBand` — same information as `UI_EV.ANNOUNCE`, for
   * systems that would rather poll than subscribe.
   */
  announceBand = null;

  #ctx = null;
  #root; #style;
  #fxLayer; #hudLayer; #bannerLayer;
  #vignette; #flash; #flashA;

  #loading; #health; #combo; #dmg; #banner; #gameOver; #hints; #reticle; #pause; #compass;
  #bossBar; #victory; #menu;
  #won = false;
  #inMenu = false;

  #unsubs = [];
  #onKey = null; #onResize = null;
  #bootRaf = 0; #bootLast = 0;
  #padRaf = 0; #padWasDown = true;

  #ready = false;
  #paused = false;
  // True when the pause came from the browser dropping pointer lock rather than
  // from the player asking. Only that kind of pause auto-resumes.
  #pausedByLockLoss = false;
  #dead = false;
  #deathT = -1;
  #vig = 0;
  #hurt = 0;
  // Set by a DEFLECT that arrived inside the HIT emit it belongs to; read and
  // cleared by that same HIT handler, one tick later at the latest.
  #rangTarget = null;
  #stats = { kills: 0, best: 0, time: 0, wave: 0 };

  constructor() {
    this.#style = document.createElement('style');
    this.#style.id = 'ui-style';
    this.#style.textContent = CSS();
    document.head.appendChild(this.#style);

    this.#root = document.getElementById('ui-root') || (() => {
      const d = document.createElement('div');
      d.id = 'ui-root';
      document.body.appendChild(d);
      return d;
    })();

    this.#fxLayer = h('<div class="lay l-fx"></div>');
    this.#hudLayer = h('<div class="lay l-hud"></div>');
    this.#bannerLayer = h('<div class="lay l-banner"></div>');
    this.#root.append(this.#fxLayer, this.#hudLayer, this.#bannerLayer);

    this.#vignette = h('<div class="fx-vig"></div>');
    this.#flash = h('<div class="fx-flash"></div>');
    this.#fxLayer.append(this.#vignette, this.#flash);
    this.#flashA = oneShot(this.#flash,
      [{ opacity: 0.85 }, { opacity: 0.28, offset: 0.22 }, { opacity: 0 }],
      { duration: 380, easing: 'cubic-bezier(0.16,0.84,0.24,1)' });

    // Up before the first asset request, so there is never a frame of bare canvas.
    this.#loading = new LoadingScreen(this.#root);
    this.#bootLast = performance.now();
    const tick = (now) => {
      const dt = Math.min(0.05, (now - this.#bootLast) / 1000);
      this.#bootLast = now;
      this.#loading.update(dt);
      // The boot loop outlives engine start: it owns the fade-out too, so the
      // HUD loop never has to know the loading screen exists.
      if (this.#loading.finished) { this.#bootRaf = 0; this.#loading = null; return; }
      this.#bootRaf = requestAnimationFrame(tick);
    };
    this.#bootRaf = requestAnimationFrame(tick);
  }

  async init(ctx) {
    this.#ctx = ctx;

    this.#health = new HealthBar(this.#hudLayer);
    this.#combo = new ComboMeter(this.#hudLayer);
    this.#reticle = new Reticle(this.#hudLayer);
    this.#compass = new HurtCompass(this.#hudLayer);
    this.#dmg = new DamageNumbers(this.#hudLayer);
    this.#banner = new WaveBanner(this.#bannerLayer, this.#hudLayer, (band) => this.#publishBand(band));
    if (!ControlHints.seen()) this.#hints = new ControlHints(this.#hudLayer);

    this.#bossBar = new BossBar(this.#hudLayer);
    this.#victory = new VictoryScreen(this.#root, {
      onRestart: () => this.#requestRestart(),
      onEndless: () => {
        this.#won = false;
        this.#ctx?.get('ai')?.waves?.continueEndless?.();
        this.#ctx?.events.emit(EV.ENDLESS_START, {});
      },
    });
    this.#menu = new MainMenu(this.#root, { onStart: () => this.#startRun() });
    this.#menu.bind(ctx);
    this.#gameOver = new GameOverScreen(this.#root, () => this.#requestRestart());
    this.#pause = new PauseMenu(this.#root, {
      onResume: () => { this.#pausedByLockLoss = false; this.setPaused(false); },
      onRestart: () => { this.setPaused(false); this.#requestRestart(); },
    });
    this.#pause.bind(ctx);

    this.#hudLayer.style.opacity = '0';
    this.#subscribe(ctx);

    this.#onResize = () => {
      this.#health?.resize();
      this.#dmg?.resize();
      this.#reticle?.resize();
    };
    addEventListener('resize', this.#onResize);

    // Pause needs its own key listener: while paused the engine loop is stopped,
    // so nothing is polling Input any more.
    this.#onKey = (e) => {
      if (this.#inMenu) {
        if (e.code === 'Enter' || e.code === 'NumpadEnter') {
          e.preventDefault();
          this.#menu?.start();
        }
        return;   // no pausing a run that has not begun
      }
      if (e.code !== 'Escape' && e.code !== 'KeyP') return;
      if (this.#gameOver?.visible) return;
      e.preventDefault();
      // Input has already buffered this same press as the 'pause' action.
      // Eat it here or the buffered press survives the stopped frames and
      // re-pauses the instant the loop resumes.
      ctx.input?.consume?.('pause');
      this.#pausedByLockLoss = false;
      this.setPaused(!this.#paused);
    };
    addEventListener('keydown', this.#onKey);
  }

  /**
   * Hold the run at the front door.
   *
   * The engine is stopped rather than merely ignored, so nothing spawns, no
   * timer advances, and the arena behind the scrim is the frame it had already
   * drawn. The HUD is hidden outright: a health bar and a wave counter behind a
   * title screen advertise a run that has not started.
   */
  #openMenu() {
    if (this.#inMenu || this.#dead) return;
    this.#inMenu = true;
    this.#hudLayer.classList.add('dim');
    this.#menu?.show();
    this.#ctx?.engine?.stop?.();
  }

  #startRun() {
    if (!this.#inMenu) return;
    this.#inMenu = false;
    this.#hudLayer.classList.remove('dim');
    // The wave director has been sitting in warmup with a stopped clock; reset
    // so the first wave gets its full intro beat rather than firing instantly.
    this.#ctx?.get('ai')?.waves?.reset?.();
    this.#ctx?.engine?.start?.();
    // Audio needs a user gesture, and clicking Start is one — but the click
    // landed on a DOM button, so nudge the context here too.
    const ac = this.#ctx?.get('audio')?.ac;
    if (ac && ac.state !== 'running') ac.resume().catch(() => {});
  }

  #on(type, fn) { this.#unsubs.push(this.#ctx.events.on(type, fn)); }

  #subscribe(ctx) {
    this.#on(EV.LOAD_PROGRESS, (p) => this.#loading?.setProgress(p?.loaded ?? 0, p?.total ?? 0, p?.label));

    this.#on(EV.READY, () => {
      this.#ready = true;
      this.#loading?.finish();
      // Deferred two frames on purpose: READY fires inside engine.init(), before
      // start(), so stopping the engine immediately would leave a black canvas
      // behind the menu. Letting it draw first means the arena itself is the
      // backdrop, which is the best thing the game has to show.
      setTimeout(() => this.#openMenu(), 120);
      this.#hudLayer.style.opacity = '';
      this.#hudLayer.animate(
        [{ opacity: 0, transform: 'translateY(1.4vmin)' }, { opacity: 1, transform: 'translateY(0)' }],
        { duration: 700, delay: 420, easing: 'cubic-bezier(0.16,0.84,0.24,1)', fill: 'backwards' }
      );
    });

    this.#on(EV.HIT, (e) => {
      const player = ctx.get('combat')?.player;
      if (!e || e.target === player || e.target === player?.root) return;
      // A blow landed: the announcement is no longer the most important thing
      // in the upper-centre band. See WaveBanner.yieldNow.
      this.#banner?.yieldNow();
      // Heavies and finishers are the crits: bigger, gold, longer-lived.
      // `lethal` is combat's own name for "this blow is predicted to finish
      // them"; `killed` is its deprecated alias, kept only until we stopped
      // reading it. Read the good name first, fall back once.
      const lethal = e.lethal ?? e.killed;
      const kind = lethal || e.heavy ? 'crit' : 'hit';
      this.#dmg?.spawn(e.point, e.damage ?? 0, kind, e.target);
      // Centre-screen confirm on the frame of contact. The reticle is the one
      // place the player is guaranteed to be looking; a hit that says nothing
      // there is a hit the player has to infer from the monster's reaction.
      //
      // `ai` answers a blow its armour soaks by emitting DEFLECT *synchronously
      // from inside this same emit*, and `ai` is registered ahead of us, so the
      // deflect is already recorded by the time this handler runs. That is the
      // only reason the HUD can tell a clean connect from a ring-off at all —
      // the HIT payload itself cannot carry a result that is decided after it.
      const rang = this.#rangTarget === e.target;
      this.#rangTarget = null;
      if (rang) this.#reticle?.confirmDeflect();
      else if (!lethal) this.#reticle?.confirm(e.heavy);
    });

    this.#on(EV.DEFLECT, (e) => {
      const player = ctx.get('combat')?.player;
      if (!e) return;
      if (e.target === player || e.target === player?.root) {
        // We took a swing and it cost us nothing: i-frames or a clean dodge.
        this.#reticle?.parry(!!e.perfect);
      } else {
        // Armour. Held for the HIT handler that is about to run this same tick.
        this.#rangTarget = e.target ?? null;
      }
    });

    this.#on(EV.PLAYER_DAMAGED, (e) => {
      this.#health?.onDamaged();
      // Taking a hit counts as contact too — the banner is in the way of the
      // fight either way, and being hit is the worst moment to be reading.
      this.#banner?.yieldNow();
      const player = ctx.get('combat')?.player;
      this.#dmg?.spawn(e?.point, e?.amount ?? 0, 'hurt', player);
      // `from` is whoever swung: a monster, occasionally a bare position.
      const f = e?.from;
      const src = f?.pos ?? f?.root?.position ?? (typeof f?.x === 'number' ? f : null);
      if (src) this.#compass?.hit(src);
      fire(this.#flashA);
      this.#hurt = 1;
    });

    this.#on(EV.COMBO, (e) => {
      const step = e?.step ?? 0;
      if (step > this.#stats.best) this.#stats.best = step;
      this.#combo?.onCombo(step, e?.timer, ctx.get('combat')?.comboTimerMax);
    });

    this.#on(EV.KILL, () => {
      this.#stats.kills++;
      this.#reticle?.confirmKill();
    });

    this.#on(EV.WAVE_START, (e) => {
      const wave = typeof e === 'number' ? e : (e?.wave ?? e?.index ?? this.#stats.wave + 1);
      const count = e?.count ?? e?.total ?? e?.monsters ?? 0;
      this.#stats.wave = wave;
      this.#banner?.announce(wave, count, {
        final: e?.final | 0,
        isBoss: !!e?.isBoss,
        title: e?.title ?? null,
      });
    });

    this.#on(EV.BOSS_SPAWN, (e) => {
      this.#bossBar?.show(e?.name ?? 'BOSS');
    });

    this.#on(EV.BOSS_HEALTH, (e) => {
      this.#bossBar?.set(e?.health01 ?? 0);
    });

    this.#on(EV.GAME_WON, () => {
      if (this.#won) return;
      this.#won = true;
      this.#bossBar?.hide();
      this.#combo?.clear(true);
      this.#hudLayer.classList.add('dim');
      // A beat before the screen: the last corpse should land, and the player
      // deserves a moment to register that the fight is actually over.
      setTimeout(() => {
        if (this.#won) this.#victory?.show(this.#stats);
      }, 900);
    });

    this.#on(EV.ENDLESS_START, () => {
      this.#hudLayer.classList.remove('dim');
    });

    this.#on(EV.WAVE_CLEAR, (e) => {
      const wave = typeof e === 'number' ? e : (e?.wave ?? this.#stats.wave);
      this.#banner?.celebrate(wave);
    });

    this.#on(EV.PLAYER_DIED, () => this.#onDeath());
    this.#on(EV.GAME_OVER, () => this.#onDeath());

    this.#on(EV.ATTACK, (e) => this.#hints?.mark(e?.heavy ? 'heavy' : 'attack'));
    this.#on(EV.DODGE, () => this.#hints?.mark('dodge'));

    // Escape is swallowed by the browser when it releases pointer lock, so a
    // lock we did not release ourselves is the player asking to pause.
    //
    // But the browser also drops the lock on its own — window focus changes,
    // an OS notification, a stray Escape — and this handler used to be one-way:
    // it paused on loss and did NOTHING on regain, so the engine stopped and
    // stayed stopped. To the player that is the game freezing for no reason,
    // and the only cure was clicking back in and finding Resume. Regaining the
    // lock now resumes, but only if the lock is why we paused: a deliberate
    // Escape must still leave the menu up.
    this.#on('input:pointerlock', (locked) => {
      if (!this.#ready || this.#dead || this.#inMenu) return;
      if (!locked) {
        // Only treat a dropped lock as "the player left". Chrome releases the
        // lock on its own while the window is still focused and the player is
        // still holding the keys down — pausing on that is the freeze that
        // appears to happen for no reason. Mouse-look stops until they click
        // back in, but movement, attacks and arrow-key look all keep working.
        const left = document.hidden || !document.hasFocus();
        if (left && !this.#paused) { this.#pausedByLockLoss = true; this.setPaused(true); }
        return;
      }
      if (this.#paused && this.#pausedByLockLoss) {
        this.#pausedByLockLoss = false;
        this.setPaused(false);
      }
    });
  }

  /**
   * The HUD's half of the announcement/impact layering agreement.
   *
   * Nothing drawn inside the WebGL canvas can composite above a DOM HUD, so an
   * in-world impact word and a centred DOM banner cannot be layered out of each
   * other's way — the conflict has to be resolved by priority and by timing.
   * The HUD's commitment: the banner is the only chrome allowed in the
   * upper-centre band, it is transient, and it vacates on first contact.
   *
   * This publishes the claim so anything that *can* move has the numbers to do
   * it with, and mirrors it onto the service registry for pull-style reads.
   */
  #publishBand(band) {
    this.announceBand = band && band.active ? band : null;
    this.#ctx?.events.emit(UI_EV.ANNOUNCE, band ?? { active: false, top: 0, bottom: 0 });
  }

  #onDeath() {
    if (this.#dead) return;
    this.#dead = true;
    this.#deathT = DEATH_DELAY;
    this.#health?.setDead(true);
    this.#combo?.clear(false);
  }

  #requestRestart() {
    const ctx = this.#ctx;
    this.#gameOver?.hide();
    this.#victory?.hide();
    this.#bossBar?.hide();
    this.#won = false;
    this.#dead = false;
    this.#deathT = -1;
    this.#health?.setDead(false);
    this.#combo?.clear(true);
    this.#dmg?.clear();
    this.#compass?.clear();
    this.#hudLayer.classList.remove('dim');
    this.#stats.kills = 0;
    this.#stats.best = 0;
    this.#stats.time = 0;

    // Nothing owns run lifetime yet, so restart is a page reload — but WHICH
    // reload path is decided synchronously, during the emit, not by a timer.
    //
    // The previous version armed a 1.4s countdown that ticked inside update().
    // Two ways that deadlocked:
    //   - setPaused(true) calls engine.stop(), so restarting from the pause menu
    //     stopped the very loop the countdown needed. It never fired.
    //   - the countdown was gated on isDead, so restarting while alive (again,
    //     the pause menu) skipped the reload even when the loop was running.
    // Either way the button was inert and only a manual browser reload recovered.
    //
    // emit() is synchronous, so a subsystem that genuinely implements in-place
    // restart can claim() during dispatch and we leave it alone. Nothing claims
    // it today, so we reload immediately — no timer, no dependence on the loop,
    // and it behaves identically whether paused, alive, or dead.
    let claimed = false;
    ctx?.events.emit(UI_EV.RESTART, { claim: () => { claimed = true; } });
    if (claimed) return;

    // Resume first: if we somehow don't reload, the engine must not be left
    // stopped with the pause overlay hidden.
    if (this.#paused) this.setPaused(false);
    location.reload();
  }

  /**
   * Pausing stops the engine loop, and the engine loop is the only thing that
   * polls Input — so on a pad, Start pauses the game and then nothing on earth
   * un-pauses it. This is a second, self-contained rAF poll that exists only
   * while the menu is up. It waits for the button to be *released* first, or the
   * very press that opened the menu would close it again on the next frame.
   */
  #padWatch(on) {
    if (this.#padRaf) { cancelAnimationFrame(this.#padRaf); this.#padRaf = 0; }
    if (!on) return;
    this.#padWasDown = true;
    const tick = () => {
      this.#padRaf = 0;
      if (!this.#paused) return;
      let down = false;
      const pads = navigator.getGamepads?.();
      if (pads) {
        for (let i = 0; i < pads.length; i++) {
          const b = pads[i]?.buttons;
          if (b && (b[9]?.pressed || b[1]?.pressed)) { down = true; break; }
        }
      }
      if (down && !this.#padWasDown) { this.setPaused(false); return; }
      this.#padWasDown = down;
      this.#padRaf = requestAnimationFrame(tick);
    };
    this.#padRaf = requestAnimationFrame(tick);
  }

  setPaused(on) {
    if (on === this.#paused || !this.#ready) return;
    this.#paused = on;
    const engine = this.#ctx?.engine;
    if (on) {
      this.#pause?.show();
      this.#hudLayer.classList.add('dim');
      engine?.stop?.();
    } else {
      this.#pause?.hide();
      this.#hudLayer.classList.remove('dim');
      // Engine.start() rebases its clock, so no dt spike on the resume frame.
      engine?.start?.();
      this.#ctx?.input?.consume?.('pause');
    }
    this.#padWatch(on);
    this.#ctx?.events.emit(UI_EV.PAUSED, { paused: on });
  }

  update(dt, ctx) {
    // Presentation clock: hitstop must not stall the HUD.
    const udt = Math.min(0.05, ctx.clock?.unscaledDt ?? dt);
    const combat = ctx.get('combat');
    const player = combat?.player;

    if (this.#ready && !this.#dead && !this.#paused) this.#stats.time += udt;
    // Unscaled, like the rest of the HUD: the boss bar has to keep draining
    // through the hitstop of the blow that drained it.
    this.#bossBar?.update(udt);

    // Gamepad Start. Keyboard pause is handled by our own key listener, which
    // must exist because this loop is stopped while the game is paused.
    if (!this.#gameOver?.visible && ctx.input?.consume?.('pause')) this.setPaused(true);

    // Only drive the bar once someone actually owns the player's health —
    // defaulting to 0 would fake a screaming danger state at boot.
    const hp = combat?.health ?? player?.health;
    if (typeof hp === 'number') {
      this.#health?.update(udt, hp, combat?.maxHealth ?? player?.maxHealth ?? 100);
    }
    this.#combo?.update(udt, combat);
    this.#banner?.update(udt, ctx.get('ai'));
    this.#hints?.update(udt, ctx.input);
    this.#gameOver?.update(udt);

    // --- screen tint --------------------------------------------------------
    // Danger vignette and hit flash share one element budget: the vignette is a
    // slow breath tied to health, the flash is a punched one-shot.
    this.#hurt = Math.max(0, this.#hurt - udt * 1.8);
    const danger = this.#health?.danger01 ?? 0;
    const breath = 0.62 + 0.38 * Math.sin((ctx.clock?.elapsed ?? 0) * 6.2);
    // Curved, not linear: the tint has to be *visible* over a sunlit arena, and
    // a straight ramp spends most of its range on values you cannot see.
    const d = Math.sqrt(danger);
    const target = clamp01(d * (0.55 + 0.6 * breath) + this.#hurt * 0.34);
    this.#vig = damp(this.#vig, target, 9, udt);
    setOpacity(this.#vignette, this.#vig);

    if (this.#deathT > 0) {
      this.#deathT -= udt;
      if (this.#deathT <= 0) {
        this.#deathT = -1;
        this.#hudLayer.classList.add('dim');
        this.#gameOver?.show(this.#stats);
      }
    }

    // A deflect record only ever belongs to the hit it arrived inside. Combat
    // resolves before us every frame, so anything still here is stale.
    this.#rangTarget = null;

    // (the restart fallback countdown lived here; #requestRestart now decides
    //  synchronously, so there is nothing left to poll)
  }

  /** After camera settles — everything here projects world space to pixels. */
  lateUpdate(dt, ctx) {
    const udt = Math.min(0.05, ctx.clock?.unscaledDt ?? dt);
    const player = ctx.get('combat')?.player;
    this.#dmg?.update(udt, ctx.camera);
    this.#reticle?.update(udt, ctx.get('camera'), ctx.camera, player);
    // Bearing is re-derived from the live camera basis every frame, so spinning
    // to face an attacker sweeps the blade around to meet you.
    this.#compass?.update(udt, ctx.camera, player?.pos);
  }

  dispose() {
    if (this.#bootRaf) cancelAnimationFrame(this.#bootRaf);
    if (this.#padRaf) cancelAnimationFrame(this.#padRaf);
    for (const u of this.#unsubs) u();
    this.#unsubs.length = 0;
    if (this.#onKey) removeEventListener('keydown', this.#onKey);
    if (this.#onResize) removeEventListener('resize', this.#onResize);
    this.#loading?.dispose();
    this.#health?.dispose();
    this.#combo?.dispose();
    this.#dmg?.dispose();
    this.#banner?.dispose();
    this.#gameOver?.dispose();
    this.#hints?.dispose();
    this.#reticle?.dispose();
    this.#compass?.dispose();
    this.#pause?.dispose();
    this.#menu?.dispose?.();
    this.#bossBar?.dispose?.();
    this.#victory?.dispose?.();
    this.#fxLayer.remove();
    this.#hudLayer.remove();
    this.#bannerLayer.remove();
    this.#style.remove();
  }
}
