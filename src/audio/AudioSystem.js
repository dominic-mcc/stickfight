import * as THREE from 'three';
import { EV } from '../core/events.js';
import { Random } from '../core/Random.js';
import { createSoundBank } from './SoundBank.js';
import { Music } from './Music.js';
import { VoiceClips } from './VoiceClips.js';
import {
  gain, biquad, osc, noiseSource, chain, makeImpulseResponse, clamp, lerp,
  shaper, limitCurve,
} from './Synth.js';

/**
 * Audio subsystem: procedural SFX, spatial mixing, adaptive score.
 *
 * There are no audio files in this project, by design. Everything you hear is
 * built out of oscillators and noise at trigger time, which buys two things a
 * sample library can't: every repeat is a different take, and the whole mix is
 * a few kilobytes of code.
 *
 * Signal flow:
 *
 *   spatial voice ─ lp ─ panner ─┬─ gSfx ──────────────────┐
 *   flat voice ──── stereo pan ──┤                         ├─ sfxBus ─┐
 *   ambience ────────────────────┴─ gFoley ─ foleyBus ─ foleyDuck ─┘  │
 *                                                                     ├─ master
 *   Music ─ musicBus ─ musicTrim ─ musicTone ─ musicFilter ─ musicDuck ┤
 *                                                                     │
 *   voice.send (post-fader) ─┐                                        │
 *   Music.wetBus ─ wetVol ─ wetGate ─┴─ reverbSend ─ hp ─┬─ nearTaps ─┐│
 *   renderer g.send() ───────┘                           ├─ farTaps ──┼ earlyGain
 *                                                        └─ conv ─ damp ─ lateGain
 *                                                              └──── reverbReturn ┘
 *
 *                              master ─ hpf ─ air ─ comp ─ limiter ─ safety ─ out
 *
 * Four things in there earn their keep.
 *
 * **foleyBus** carries footsteps, props and dust; an impact ducks it, so a
 * barrel bouncing away never competes with the hit that launched it.
 *
 * **voice.send** is a post-fader aux send. Before it existed, sounds reached
 * the reverb only from inside their own renderers, at whatever amplitude the
 * tapped node happened to have — measured spread: 33dB between a hit and a
 * monster. Now `wet` in the sound bank means the same thing everywhere.
 *
 * **nearTaps / farTaps** are the early-reflection banks, crossfaded by where
 * the listener is standing. See `#updateSpace`.
 *
 * **limiter + safety** are a second, brutal compressor and then a zero-latency
 * waveshaper: the first shapes dynamics, the pair guarantee that six
 * simultaneous monsters cannot clip the output no matter what.
 */

const VOICE_COUNT = 26;      // spatial one-shots in flight
const FLAT_VOICE_COUNT = 10; // non-positional (UI, player-centric)
const BUDGET_WINDOW = 0.1;   // seconds
const BUDGET_MAX = 12;       // low-priority sounds start getting dropped past this
const EMPTY = Object.freeze({});
const MONSTER_ID = /^mon(ster)?[_-]/i;

// module-scope scratch — these run every frame and must not allocate
const _pos = new THREE.Vector3();
const _stick = new THREE.Vector3();

export class AudioSystem {
  static name = 'audio';

  ac = null;
  music = null;
  ready = false;

  #ctx = null;
  #bank = createSoundBank();
  // Deliberately *not* ctx.rng: consuming the shared seeded stream from audio
  // would make gameplay non-deterministic depending on how many sounds played.
  #rng = new Random(0xa5d10e);

  #unsubs = [];
  #gestureHandler = null;
  #visHandler = null;
  #wakeHandler = null;

  #voices = [];
  #flat = [];
  #lastPlay = Object.create(null);
  #budgetCount = 0;
  #budgetEnd = 0;
  #warned = new Set();

  // adaptive-intensity state
  #extIntensity = 0;
  #extIntensityUntil = 0;
  #heat = 0;
  #intensity = 0;
  #musicMuted = false;

  // hitstop
  #frozen = false;
  #bendRelease = 0;

  // self-driven fallbacks (suppressed as soon as a peer takes over)
  #stridePhase = 0.5;
  #extFootstepUntil = 0;
  #extVoiceUntil = 0;
  // weak: monsters are pooled and recycled by ai, and audio must never be the
  // reason a dead one stays reachable
  #monsterState = new WeakMap();
  #updateFailed = false;
  #failCount = 0;
  #retryT = 0;

  // swing tracking — the whoosh waits for the stick to actually move
  #stickPrev = new THREE.Vector3();
  #stickTracked = false;
  #swing = { armed: false, deadline: 0, index: 0, heavy: false };

  #listenerPos = new THREE.Vector3();

  // Reusable facade + opts. play() is synchronous, so a single scratch object
  // per purpose is safe and keeps triggering allocation-free.
  #g = {
    ac: null, out: null, rng: this.#rng, t: 0,
    send: (node, amount) => {
      if (!this.reverbSend || amount <= 0) return;
      // The tapped node lives *upstream* of the voice's output gain, so the
      // send has to re-apply that gain by hand. Without this, changing a
      // sound's level in the bank silently changes its wet/dry balance — turn
      // an impact up 2x and it gets drier, which is the opposite of what a
      // louder impact should sound like.
      const s = gain(this.ac, amount * this.#wetScale * this.#voiceGain);
      node.connect(s).connect(this.reverbSend);
    },
  };
  #wetScale = 1;
  #voiceGain = 1;
  #o = {
    position: null, pitch: 1, gain: 1, speed: 0.6, surface: 'dirt',
    kind: null, heavy: false, count: 0, dir: null, pan: 0, key: 0,
  };
  #toneCut = 20000;
  #nextAmbient = 0;
  #footLeft = false;

  #wave = 0;

  // acoustic space
  #world = null;
  #openness = 1;        // 0 = against the boundary stones, 1 = open ground
  #appliedOpen = -1;
  #reverbBase = 1.45;

  async init(ctx) {
    this.#ctx = ctx;
    this.#subscribe(ctx);

    // Creating an AudioContext before the page has been interacted with makes
    // Chrome log an autoplay warning, so we only construct it once a gesture
    // has happened (or has already happened, e.g. after a soft reload).
    if (navigator.userActivation?.hasBeenActive) this.#boot();
    else this.#armGesture();

    this.#visHandler = () => {
      if (!this.ac) return;
      if (document.hidden) this.ac.suspend().catch(() => {});
      else this.ac.resume().catch(() => {});
    };
    document.addEventListener('visibilitychange', this.#visHandler);

    // The watchdog lives in update(), but pausing calls engine.stop() and the
    // update loop with it — so a context that dies while paused would stay dead
    // until the player unpaused. These fire regardless of the loop, and 'focus'
    // in particular covers switching windows without the tab becoming hidden.
    this.#wakeHandler = () => {
      if (globalThis.__NO_WATCHDOG) return;
      if (this.ac && !document.hidden && this.ac.state !== 'running') {
        this.ac.resume().catch(() => this.#armGesture());
      }
    };
    for (const e of ['focus', 'pointerdown', 'keydown']) {
      addEventListener(e, this.#wakeHandler, { passive: true });
    }
    document.addEventListener('pointerlockchange', this.#wakeHandler);
  }

  /* ---------------------------------------------------------------------- */
  /* boot                                                                    */
  /* ---------------------------------------------------------------------- */

  #armGesture() {
    if (this.#gestureHandler) return;
    this.#gestureHandler = () => {
      this.#boot();
      // resume() must be called from inside the gesture handler itself
      this.ac?.resume().catch(() => {});
      this.#disarmGesture();
    };
    for (const e of ['pointerdown', 'keydown', 'touchstart', 'mousedown']) {
      addEventListener(e, this.#gestureHandler, { capture: true, passive: true });
    }
  }

  #disarmGesture() {
    if (!this.#gestureHandler) return;
    for (const e of ['pointerdown', 'keydown', 'touchstart', 'mousedown']) {
      removeEventListener(e, this.#gestureHandler, { capture: true });
    }
    this.#gestureHandler = null;
  }

  #boot() {
    if (this.ac) return;
    const AC = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!AC) return;                     // no Web Audio: the game still runs, silently

    const ac = new AC({ latencyHint: 'interactive' });
    this.ac = ac;
    this.#g.ac = ac;

    const cfg = this.#ctx?.config?.audio ?? { masterGain: 0.8, sfxGain: 0.9, musicGain: 0.42 };

    // --- master chain ------------------------------------------------------
    // Glue compressor: gentle, and *musical* — it exists to stop a six-monster
    // pile-up from clipping, not to squash the dynamics that make hits heavy.
    const comp = ac.createDynamicsCompressor();
    comp.threshold.value = -13;
    comp.knee.value = 26;
    comp.ratio.value = 3.2;
    comp.attack.value = 0.004;
    comp.release.value = 0.22;
    this.comp = comp;

    // Brickwall after it. Nothing artistic about this one: 20:1 at -1.2dB with
    // a 1ms attack means the output physically cannot reach full scale, which
    // is the only way to be sure an unlucky pile-up never crackles.
    const limiter = ac.createDynamicsCompressor();
    limiter.threshold.value = -1.2;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.06;
    this.limiter = limiter;

    // 26Hz highpass: everything below it is inaudible on any speaker a player
    // owns, and it eats headroom the sub thumps want.
    const rumble = biquad(ac, 'highpass', 26, 0.6);
    // and a little air, so the whole mix doesn't sit behind a blanket
    const air = biquad(ac, 'highshelf', 6200, 0.7, 2.5);
    this.masterHP = rumble;
    this.air = air;

    // Last stage, and the only one with no attack time. See limitCurve().
    // `oversample: none` is deliberate: an oversampled waveshaper resamples
    // through an interpolation filter that overshoots, which measured 1.02 on
    // the pile-up test — i.e. it reintroduced exactly the clipping this stage
    // exists to prevent. Unfiltered, the curve is a mathematical guarantee.
    const safety = shaper(ac, limitCurve(0.75), 'none');
    this.safety = safety;

    this.master = gain(ac, cfg.masterGain ?? 0.8);
    chain(this.master, rumble, air, comp, limiter, safety, ac.destination);

    this.sfxBus = gain(ac, cfg.sfxGain ?? 0.9);
    this.sfxBus.connect(this.master);

    // Foley (steps, props, dust, skids) sits on its own bus so an impact can
    // push it out of the way. Everything sounds bigger when the small stuff
    // gets out of the way for it.
    this.foleyDuck = gain(ac, 1);
    this.foleyBus = gain(ac, 0.85);
    chain(this.foleyBus, this.foleyDuck, this.sfxBus);

    this.musicBus = gain(ac, cfg.musicGain ?? 0.42);
    // Adaptive tone, separate from `musicFilter` so hitstop and intensity can
    // both shape the score without stamping on each other's schedules. Calm =
    // muffled and far away; a full fight = wide open. Layer gains alone make
    // the score *bigger*; this is what makes it get *closer*.
    this.musicTone = biquad(ac, 'lowpass', 20000, 0.7);
    // Fixed trim under the user-facing slider. Measured offline, the score was
    // sitting at roughly the same RMS as a landed hit's peak — a score that
    // loud isn't a bed, it's a competitor.
    this.musicTrim = gain(ac, 0.6);
    this.musicFilter = biquad(ac, 'lowpass', 20000, 0.9);
    this.musicDuck = gain(ac, 1);
    chain(this.musicBus, this.musicTrim, this.musicTone, this.musicFilter, this.musicDuck, this.master);

    // --- reverb ------------------------------------------------------------
    // Two reverbs, not one.
    //
    // A single convolver is the standard mistake, and it is audible: it makes
    // every position in the arena sound identical, and it makes an *outdoor*
    // arena sound like a hall, because the only thing a convolver can give you
    // is a diffuse tail. What actually tells a player where they are standing
    // is the **early reflections** — the first 10–90ms, a handful of discrete
    // echoes off whatever is nearby. Standing against the standing stones,
    // those arrive in 8ms and loud. In the middle of the field they arrive in
    // 60ms and quiet, and there is barely any tail at all because the sky does
    // not reflect.
    //
    //   send ─ hp ─┬─ nearTaps ─┐
    //              ├─ farTaps  ─┼─ earlyGain ─┐
    //              └─ lateHP ─ conv ─ lateDamp ─ lateGain ─┴─ return ─ master
    //
    // `nearTaps` and `farTaps` are two static delay banks, crossfaded by how
    // close the listener is to the arena wall. Crossfading two banks rather
    // than modulating one bank's delay times matters: sliding a DelayNode's
    // time pitch-shifts whatever is in it, so a player walking toward a wall
    // would hear the room warble.
    this.reverbSend = gain(ac, 1);
    const sendHP = biquad(ac, 'highpass', 220, 0.7);
    this.reverbSend.connect(sendHP);

    this.earlyGain = gain(ac, 0.62);
    this.lateGain = gain(ac, 0.44);
    this.reverbReturn = gain(ac, 1.45);
    chain(this.earlyGain, this.reverbReturn, this.master);
    this.lateGain.connect(this.reverbReturn);

    // [delay seconds, gain, pan] — irregular spacing on purpose. Evenly spaced
    // taps comb-filter into a metallic ring; these are the sort of intervals
    // you get off scattered rock.
    const NEAR_TAPS = [
      [0.0071, 0.62, -0.55], [0.0113, 0.50, 0.62], [0.0166, 0.42, 0.28],
      [0.0231, 0.33, -0.74], [0.0307, 0.26, 0.44], [0.0402, 0.19, -0.32],
    ];
    const FAR_TAPS = [
      [0.0284, 0.40, -0.42], [0.0397, 0.35, 0.51], [0.0518, 0.29, -0.66],
      [0.0669, 0.23, 0.34], [0.0832, 0.17, -0.25], [0.1041, 0.12, 0.58],
    ];
    // Each tap is *two* delays, one per ear, a fraction of a millisecond apart.
    // That interaural time difference is not a detail — a StereoPanner feeds
    // both ears the same samples at different levels, which is perfectly
    // correlated, and a bank of those collapses the whole reverb to the centre.
    // Measured: panner taps put the stereo width of a landed hit at 0.24 where
    // the old convolver alone gave 0.98. Different arrival times per ear give
    // both the azimuth and the decorrelation, which is also what actually
    // happens to a reflection off a rock two metres to your left.
    const bank = (taps, tone) => {
      const input = gain(ac, 1);
      const split = ac.createChannelSplitter(2);
      const merge = ac.createChannelMerger(2);
      const lp = biquad(ac, 'lowpass', tone, 0.6);
      const out = gain(ac, 0);
      input.connect(split);
      for (const [time, g, pan] of taps) {
        const itd = 0.00062 * pan;                    // ±0.6ms: a real head
        const lvlL = Math.sqrt((1 - pan) * 0.5) * g;
        const lvlR = Math.sqrt((1 + pan) * 0.5) * g;
        for (let ch = 0; ch < 2; ch++) {
          const d = ac.createDelay(0.3);
          d.delayTime.value = Math.max(0.001, time + (ch === 0 ? -itd : itd));
          const tg = gain(ac, ch === 0 ? lvlL : lvlR);
          split.connect(d, ch);
          d.connect(tg).connect(merge, 0, ch);
        }
      }
      chain(merge, lp, out).connect(this.earlyGain);
      return { input, out };
    };
    // Near reflections keep their top end (you are right next to the stone);
    // far ones have crossed 20m of air twice and lost it.
    this.nearEarly = bank(NEAR_TAPS, 8500);
    this.farEarly = bank(FAR_TAPS, 4600);
    sendHP.connect(this.nearEarly.input);
    sendHP.connect(this.farEarly.input);
    this.nearEarly.out.gain.value = 0.22;
    this.farEarly.out.gain.value = 0.92;

    // Late tail. 1.15s, heavily damped: this is an open field ringed by stone,
    // not a cathedral. The previous 2.0s/decay-2.7 tail measured over 3
    // seconds of audible decay on a *light stick hit* — every impact smeared
    // into the next one.
    const conv = ac.createConvolver();
    conv.buffer = makeImpulseResponse(ac, { seconds: 1.15, decay: 3.2, damping: 0.86, preDelay: 0.028 });
    // Rolling off the send below 300Hz keeps the tail from turning low hits to
    // mud — the classic mistake with a single global reverb.
    const lateHP = biquad(ac, 'highpass', 300, 0.7);
    this.lateDamp = biquad(ac, 'lowpass', 3600, 0.6);
    chain(sendHP, lateHP, conv, this.lateDamp, this.lateGain);

    // --- voice pools -------------------------------------------------------
    // Each voice ends in two mutually-exclusive gains, one per bus. Switching
    // a gain at trigger time is free; a second pool would not be.
    //
    // Each also carries a **post-fader aux send**, which is the one piece of
    // mixing-desk architecture this system was missing. Sounds used to reach
    // the reverb only through `g.send()`, tapped at whatever node inside the
    // renderer happened to be convenient — and the amplitude at that node
    // varies by more than thirty decibels between cues. Measured wet-to-dry
    // ratio before this: monster_die -12.6dB, whoosh -24dB, hit_heavy -33dB,
    // prop_barrel -45dB. In other words the impacts and the props had no
    // reverb at all, the creatures were swimming in it, and nobody could have
    // told you that from reading the code. A send taken after the voice's own
    // output gain is proportional to what is actually heard, so a per-sound
    // `wet` value finally means the same thing for every sound.
    for (let i = 0; i < VOICE_COUNT; i++) {
      const out = gain(ac, 1);
      const lp = biquad(ac, 'lowpass', 20000, 0.7);
      const panner = ac.createPanner();
      panner.panningModel = 'HRTF';
      panner.distanceModel = 'inverse';
      panner.refDistance = 3.5;
      panner.maxDistance = 60;
      panner.rolloffFactor = 1.05;
      const gSfx = gain(ac, 1);
      const gFoley = gain(ac, 0);
      const send = gain(ac, 0);
      chain(out, lp, panner);
      panner.connect(gSfx).connect(this.sfxBus);
      panner.connect(gFoley).connect(this.foleyBus);
      out.connect(send).connect(this.reverbSend);
      this.#voices.push({ out, lp, panner, gSfx, gFoley, send, freeAt: 0, priority: 0 });
    }
    for (let i = 0; i < FLAT_VOICE_COUNT; i++) {
      const out = gain(ac, 1);
      const pan = ac.createStereoPanner();
      const gSfx = gain(ac, 1);
      const gFoley = gain(ac, 0);
      const send = gain(ac, 0);
      chain(out, pan);
      pan.connect(gSfx).connect(this.sfxBus);
      pan.connect(gFoley).connect(this.foleyBus);
      out.connect(send).connect(this.reverbSend);
      this.#flat.push({ out, pan, gSfx, gFoley, send, freeAt: 0, priority: 0 });
    }

    this.#buildAmbience();

    // The score's sends go through a volume+duck pair of our own rather than
    // straight into reverbSend, so the music slider and every duck reach the
    // score's reverb as well as its dry signal. See Music's `wetBus`.
    this.musicWetGate = gain(ac, 1);
    this.musicWetVol = gain(ac, (cfg.musicGain ?? 0.42) * 0.6);
    chain(this.musicWetVol, this.musicWetGate, this.reverbSend);

    this.music = new Music(ac, this.musicBus, this.musicWetVol, this.#rng);

    // Recorded voice lines get their own bus into master, NOT into sfxBus:
    // they need an independent slider, and routing them through sfx would mean
    // the effects slider silently moved them too. Master (and its limiter)
    // still applies. Loaded lazily — the game must boot and stay playable
    // whether or not these ever arrive.
    this.voiceBus = gain(ac, cfg.voiceGain ?? 0.95);
    this.voiceBus.connect(this.master);
    this.voice = new VoiceClips(ac, this.voiceBus);
    this.voice.load();
    this.music.setIntensity(0);
    this.music.start(ac.currentTime);

    this.ready = true;

    // If the context comes back suspended (Safari), retry on the next gesture.
    ac.onstatechange = () => {
      if (ac.state === 'suspended') this.#armGesture();
    };
  }

  /**
   * Room tone. Almost inaudible on its own, but silence between swings reads as
   * "the audio broke" — a bed of moving air reads as "you are somewhere".
   */
  #buildAmbience() {
    const ac = this.ac;
    const rng = this.#rng;

    const low = noiseSource(ac, 'brown', rng);
    const lowF = biquad(ac, 'lowpass', 340, 0.9);
    const lowG = gain(ac, 0.14);
    // Room tone rides the foley bus, so the freeze-frame duck takes it too. A
    // hitstop with the air still breathing underneath isn't a freeze.
    chain(low, lowF, lowG, this.foleyBus);
    const drift = osc(ac, 'sine', 0.043);
    const driftG = gain(ac, 130);
    drift.connect(driftG).connect(lowF.frequency);
    const breathe = osc(ac, 'sine', 0.071);
    const breatheG = gain(ac, 0.03);
    breathe.connect(breatheG).connect(lowG.gain);

    const air = noiseSource(ac, 'white', rng);
    const airF = biquad(ac, 'bandpass', 5200, 0.5);
    const airG = gain(ac, 0.011);
    chain(air, airF, airG, this.foleyBus);
    const airDrift = osc(ac, 'sine', 0.029);
    const airDriftG = gain(ac, 1400);
    airDrift.connect(airDriftG).connect(airF.frequency);

    const t = ac.currentTime;
    low.start(t, low.__offset);
    air.start(t, air.__offset);
    drift.start(t); breathe.start(t); airDrift.start(t);
    this._ambience = [low, air, drift, breathe, airDrift];
  }

  /* ---------------------------------------------------------------------- */
  /* events                                                                  */
  /* ---------------------------------------------------------------------- */

  #subscribe(ctx) {
    const on = (type, fn) => this.#unsubs.push(ctx.events.on(type, fn));

    on(EV.SOUND, (p) => {
      if (!p?.id) return;
      const pos = p.position ?? p.point ?? p.pos ?? null;
      // Peers that emit their own footsteps / creature voices take priority;
      // our self-driven fallbacks stand down while they're active.
      const key = this.#bank.resolve(p.id);
      const now = this.ac?.currentTime ?? 0;
      // `mon_step` also resolves to 'footstep'. Standing our own footsteps down
      // because a *monster* took a step would leave the player walking silently
      // for the whole fight — only a peer voicing the player counts.
      const monsterId = MONSTER_ID.test(p.id);
      if (!monsterId && (key === 'footstep' || key === 'land')) this.#extFootstepUntil = now + 3;
      else if (key && key.startsWith('monster_')) this.#extVoiceUntil = now + 4;
      this.#o.position = pos;
      this.#o.pitch = p.pitch ?? 1;
      this.#o.gain = p.gain ?? 1;
      this.#o.kind = p.kind ?? null;
      this.#o.surface = p.surface ?? 'dirt';
      this.#o.speed = p.speed ?? 0.6;
      this.#o.heavy = !!p.heavy;
      this.#o.count = p.count ?? 0;
      this.#o.dir = p.dir ?? null;
      this.#o.key = this.music?.transpose ?? 0;
      this.play(p.id, this.#o);
    });

    on(EV.HIT, (p) => {
      const heavy = !!p?.heavy;
      const pos = p?.point ?? p?.target?.pos ?? null;
      const pitch = 1 / (1 + (p?.damage ?? 12) * 0.006);  // bigger damage, deeper thock
      // ai emits HIT for monster→player too. A wooden stick thock plus a
      // monster yelp is exactly wrong for that: it's the *player* being hit,
      // and the monster doing the hitting has no reason to complain about it.
      const onPlayer = !p?.target?.kind && !!p?.attacker?.kind;

      this.#reset(pos);
      this.#o.pitch = pitch * this.#rng.range(0.96, 1.05);
      this.#o.heavy = heavy;
      this.play(onPlayer ? 'player_hurt' : (heavy ? 'hit_heavy' : 'hit_light'), this.#o);

      const now = this.ac?.currentTime ?? 0;
      if (!onPlayer && now >= this.#extVoiceUntil) {
        this.#reset(pos);
        this.#o.kind = p?.target?.kind ?? null;
        this.play('monster_hurt', this.#o);
      }

      // big hits punch a hole in the music so the impact owns the moment, and
      // shove the small stuff out of the way for a beat
      this.#duck(heavy ? 0.45 : 0.20, 0.012, heavy ? 0.42 : 0.22);
      this.#duckFoley(heavy ? 0.5 : 0.3, heavy ? 0.32 : 0.2);
      this.#heat = clamp(this.#heat + (heavy ? 0.17 : 0.10), 0, 1);
    });

    on(EV.KILL, (p) => {
      const pos = p?.point ?? p?.target?.pos ?? null;
      this.#reset(pos);
      this.#o.kind = p?.target?.kind ?? null;
      this.play('monster_die', this.#o);
      this.#reset(pos);
      this.#o.heavy = true;
      this.#o.pitch = 0.9;
      // 'hit_kill' rather than a pitched-down heavy: combat also emits a
      // hit_kill sound event on the same frame, and the per-sound cooldown
      // then collapses the two into one instead of doubling the transient.
      this.play('hit_kill', this.#o);
      this.#duck(0.5, 0.01, 0.5);
      this.#duckFoley(0.6, 0.42);
      this.#heat = clamp(this.#heat + 0.16, 0, 1);
      // The recorded kill line rides on top of the synthesised death, and is
      // slightly pitch-varied so a run of kills doesn't machine-gun one take.
      this.voice?.play('monster_kill', { pitch: 0.96 + this.#rng.next() * 0.08 });
    });

    on(EV.DEFLECT, (p) => {
      this.#reset(p?.point ?? null);
      this.play('deflect', this.#o);
      this.#duck(0.25, 0.012, 0.22);
    });

    on(EV.ATTACK, (p) => {
      // Don't play the whoosh yet — arm it. A swing has anticipation before it
      // has speed, and firing on the input makes the sound lead the animation.
      // #updateSwing releases it the moment the stick actually accelerates.
      const s = this.#swing;
      s.armed = true;
      s.index = clamp(p?.index ?? 0, 0, 3);
      s.heavy = !!p?.heavy;
      s.deadline = (this.ac?.currentTime ?? 0) + 0.12;
      this.#heat = clamp(this.#heat + 0.05, 0, 1);
    });

    on(EV.DODGE, (p) => {
      this.#reset(null);
      this.#o.dir = p?.dir ?? null;
      this.play('dodge', this.#o);
    });

    on(EV.PLAYER_DAMAGED, () => {
      this.#reset(null);
      this.play('player_hurt', this.#o);
      this.#duck(0.55, 0.008, 0.6);
      this.#duckFoley(0.65, 0.5);
      this.#heat = clamp(this.#heat + 0.28, 0, 1);
      // the score dips a semitone flat for a beat — cheap, very effective panic
      this.music?.setBend(-45, 0.05);
      this.#bendRelease = Math.max(this.#bendRelease, 0.45);
    });

    on(EV.COMBO, (p) => {
      const step = p?.step ?? 0;
      if (step < 2) return;
      this.#reset(null);
      this.#o.count = step;
      this.play('combo', this.#o);
    });

    const die = () => {
      if (this.#musicMuted) return;
      this.#musicMuted = true;
      this.music?.punctuate('fail');
      this.#reset(null);
      this.play('fail_trombone', this.#o);
      // A monster kill line still ringing out under the player's own death is
      // the wrong joke; cut it and let the death line own the moment.
      this.voice?.stop('monster_kill', 0.18);
      this.voice?.play('player_death');
      this.#extIntensity = 0;
      this.#extIntensityUntil = Infinity;
      this.#heat = 0;
      if (this.ac) {
        // pull the score down but not out — the trombone needs a room to sit in
        this.musicBus.gain.setTargetAtTime(0.02, this.ac.currentTime + 0.05, 0.35);
        this.musicWetVol.gain.setTargetAtTime(0.012, this.ac.currentTime + 0.05, 0.35);
      }
    };
    on(EV.PLAYER_DIED, die);
    on(EV.GAME_OVER, die);

    // The death line runs 26.9s — longer than the game-over screen usually
    // lives. UISystem currently falls back to a page reload (which would tear
    // down the context anyway), but if restart ever becomes in-place, an
    // un-stopped clip would play over the top of a fresh run.
    on('game:restart', () => {
      this.voice?.stop(null, 0.15);
      this.#musicMuted = false;
      this.#restoreMusic();
    });

    on(EV.WAVE_START, (p) => {
      this.#restoreMusic();
      // A wave is a new movement, not the same loop louder: new key, and on
      // alternate waves a different harmony underneath it.
      const n = Number.isFinite(p?.wave) ? p.wave : Number.isFinite(p?.index) ? p.index : ++this.#wave;
      this.#wave = n;
      this.music?.setSection(n - 1);
      this.music?.punctuate('start');
      this.#reset(null);
      this.play('wave_start', this.#o);
      this.#extIntensity = Math.max(this.#extIntensity, 0.45);
      this.#extIntensityUntil = (this.ac?.currentTime ?? 0) + 8;
    });

    on(EV.WAVE_CLEAR, () => {
      this.music?.punctuate('clear');
      this.#reset(null);
      this.play('wave_clear', this.#o);
      this.#heat = 0;
      this.#extIntensity = 0.12;
      this.#extIntensityUntil = (this.ac?.currentTime ?? 0) + 6;
    });

    on(EV.MUSIC_INTENSITY, (p) => {
      const v = typeof p === 'number' ? p : p?.intensity;
      if (typeof v !== 'number') return;
      this.#extIntensity = clamp(v, 0, 1);
      // an explicit request stays authoritative for a while, then decays back
      // to whatever the fight itself implies
      this.#extIntensityUntil = (this.ac?.currentTime ?? 0) + 4;
    });
  }

  #restoreMusic() {
    this.#musicMuted = false;
    if (!this.ac) return;
    const cfg = this.#ctx?.config?.audio;
    this.musicBus.gain.setTargetAtTime(cfg?.musicGain ?? 0.42, this.ac.currentTime, 0.4);
    this.musicWetVol.gain.setTargetAtTime((cfg?.musicGain ?? 0.42) * 0.6, this.ac.currentTime, 0.4);
    this.#extIntensityUntil = 0;
  }

  /** Reset the shared opts scratch before filling in a trigger. */
  #reset(position) {
    const o = this.#o;
    o.position = position;
    o.pitch = 1;
    o.gain = 1;
    o.speed = 0.6;
    o.surface = 'dirt';
    o.kind = null;
    o.heavy = false;
    o.count = 0;
    o.dir = null;
    o.pan = 0;
    // Everything pitched in the bank is written in E minor. Once the score
    // starts changing key per wave, a combo chime or a victory bell that
    // doesn't move with it is simply a wrong note.
    o.key = this.music?.transpose ?? 0;
    return o;
  }

  /* ---------------------------------------------------------------------- */
  /* playback                                                                */
  /* ---------------------------------------------------------------------- */

  /**
   * Direct API. `opts`: { position, pitch, gain, speed, surface, kind, heavy,
   * count, dir, delay }. Unknown ids are keyword-matched to the nearest sound.
   */
  play(id, opts = EMPTY) {
    const ac = this.ac;
    if (!ac || !this.ready || ac.state !== 'running') return false;

    const key = this.#bank.resolve(id);
    if (!key) {
      // A peer asked for something with no plausible match. Say so once, under
      // debug only — silently swallowing it wastes someone else's afternoon.
      if (this.#ctx?.config?.debug?.enabled && !this.#warned.has(id)) {
        this.#warned.add(id);
        console.warn(`[audio] no sound matches id "${id}"`);
      }
      return false;
    }
    const d = this.#bank.defs.get(key);
    const now = ac.currentTime;

    // per-sound minimum interval: stops a 5-monster simultaneous hit from
    // stacking into one 5x-loud transient
    const last = this.#lastPlay[key];
    if (last !== undefined && now - last < d.cooldown) return false;

    if (now > this.#budgetEnd) { this.#budgetEnd = now + BUDGET_WINDOW; this.#budgetCount = 0; }
    // Graded budget rather than a cliff. The old rule dropped everything below
    // priority 3 past twelve voices in 100ms and let everything else through,
    // which meant a wave of prop collisions could still fill the pool and a
    // *kill* had exactly the same allowance as a hay bale. Each priority step
    // buys three more slots: dust and footsteps stop at 3 sounds per 100ms, a
    // barrel at 9, a landed hit at 15, a kill at 21.
    if (this.#budgetCount >= BUDGET_MAX + (d.priority - 3) * 3) return false;
    this.#budgetCount++;
    this.#lastPlay[key] = now;

    const pos = opts.position;
    const spatial = d.spatial && !!pos;

    let dist = 0;
    let occl = 0;
    let wet = 1;
    if (spatial) {
      dist = this.#listenerPos.distanceTo(pos);
      // farther sounds are duller and wetter — the two cues that sell distance
      wet = 1 + clamp(dist / 26, 0, 1) * 1.7;

      const world = this.#world;
      if (world) {
        // Occlusion, done once per trigger rather than per frame: is there a
        // barrel or a crate standing on the line between the listener and the
        // source? Sampling the midpoint catches the case that matters (a
        // monster on the far side of a prop) and costs one array scan.
        if (dist > 2.2 && world.propNear) {
          const p = world.propNear(
            (pos.x + this.#listenerPos.x) * 0.5,
            (pos.z + this.#listenerPos.z) * 0.5,
            1.25,
          );
          if (p && !p.broken) occl = clamp((p.radius ?? 0.5) * 1.8, 0.3, 0.85);
        }
        // A sound made next to the boundary stones throws back more early
        // energy than the same sound made in the middle of the field.
        const lim = world.wallLimit ?? world.arenaRadius ?? 21;
        const r = Math.hypot(pos.x, pos.z);
        wet *= lerp(1, 1.4, clamp((r - (lim - 7)) / 7, 0, 1));
      }
      // An occluded source loses its direct path but keeps its reflected one,
      // so it gets quieter *and* wetter. Only lowering the volume reads as
      // "further away"; the wet/dry flip is what reads as "behind something".
      wet *= lerp(1, 1.55, occl);
    }
    this.#wetScale = wet;

    const v = spatial
      ? this.#acquire(this.#voices, now, d.priority)
      : this.#acquire(this.#flat, now, d.priority);
    if (!v) return false;
    const level = d.gain * (opts.gain ?? 1) * lerp(1, 0.55, occl);
    this.#voiceGain = level;
    v.priority = d.priority;
    v.out.gain.cancelScheduledValues(now);
    // 1.5ms ramp rather than a step: when this voice was *stolen*, the sound
    // still ringing in it has its level yanked, and a step there clicks.
    v.out.gain.setValueAtTime(v.out.gain.value, now);
    v.out.gain.linearRampToValueAtTime(level, now + 0.0015);

    const foley = d.bus === 'foley';
    v.gSfx.gain.setValueAtTime(foley ? 0 : 1, now);
    v.gFoley.gain.setValueAtTime(foley ? 1 : 0, now);
    v.send.gain.setValueAtTime(d.wet * clamp(wet, 0, 3.5), now);

    if (spatial) {
      const p = v.panner;
      if (p.positionX) {
        p.positionX.setValueAtTime(pos.x, now);
        p.positionY.setValueAtTime(pos.y, now);
        p.positionZ.setValueAtTime(pos.z, now);
      } else {
        p.setPosition(pos.x, pos.y, pos.z);
      }
      // distance dulls; a prop in the way dulls a great deal more
      v.lp.frequency.setValueAtTime(
        lerp(19000, 1900, clamp(dist / 34, 0, 1)) * lerp(1, 0.085, occl),
        now,
      );
    } else if (v.pan) {
      v.pan.pan.cancelScheduledValues(now);
      v.pan.pan.setValueAtTime(clamp(opts.pan ?? 0, -1, 1), now);
    }

    // 6ms of lead-in keeps every ramp strictly in the future (scheduling in the
    // past produces clicks), plus a sub-4ms random offset so two identical
    // sounds fired on the same frame never phase-cancel into a comb filter.
    const t = now + 0.006 + this.#rng.range(0, 0.004) + (opts.delay ?? 0);
    this.#g.out = v.out;
    this.#g.t = t;

    let dur = 0.5;
    try {
      dur = d.render(this.#g, opts) ?? 0.5;
    } catch (err) {
      console.error(`[audio] "${key}" failed to render:`, err);
    }
    v.freeAt = t + dur + 0.15;
    return true;
  }

  /**
   * Find a voice, by salience.
   *
   * The old version stole whichever voice was closest to finishing, with no
   * regard for what was in it. With 65 props in the arena that is a real bug,
   * not a theoretical one: a monster shouldering three barrels can fill the
   * pool with foley, and the stick hit that follows would evict a *landed
   * kill* purely because the kill happened to be further through its envelope.
   *
   * The rule now: never take a voice from something more important. Prefer the
   * least important thing playing, and among equals the one nearest the end. A
   * request that can only displace its betters is refused outright — silence
   * is a better failure than a truncated kill.
   */
  #acquire(pool, now, priority = 1) {
    let victim = null;
    let victimPri = Infinity;
    for (let i = 0; i < pool.length; i++) {
      const v = pool[i];
      if (v.freeAt <= now) return v;
      const p = v.priority ?? 0;
      if (p > victimPri) continue;
      if (p < victimPri || v.freeAt < victim.freeAt) { victim = v; victimPri = p; }
    }
    if (victimPri < priority) return victim;
    // Nothing less important is playing. A high-priority cue may still take the
    // oldest of its equals — two kills in the same frame is a real situation
    // and the second one must be heard.
    if (priority >= 4 && victimPri <= priority) return victim;
    return null;
  }

  /* ---------------------------------------------------------------------- */
  /* per-frame                                                               */
  /* ---------------------------------------------------------------------- */

  update(dt, ctx) {
    if (!this.ac || !this.ready) return;

    // The watchdog runs BEFORE the failure gate, deliberately. It used to live
    // after it, which meant a single exception in the audio update disabled the
    // one thing capable of bringing audio back — recovery switched off by the
    // fault it exists to recover from.
    this.#watchdog(ctx.clock.unscaledDt || dt);

    if (this.#updateFailed) {
      // Not permanent any more. A transient throw (a monster recycled mid-walk,
      // a prop freed between frames) used to mute audio for the rest of the
      // session; now we neutralise the graph, wait, and try again.
      this.#retryT -= ctx.clock.unscaledDt || dt;
      if (this.#retryT <= 0) this.#updateFailed = false;
      return;
    }

    const now = this.ac.currentTime;
    // audio must not slow down during hitstop, so everything here runs on
    // unscaled time
    const rdt = ctx.clock.unscaledDt || dt;

    // The engine's update loop is unguarded: a throw here would take ui and
    // render down with it. Nothing about audio is worth a black screen, so a
    // failure mutes this system and lets the game keep running.
    try {
      this.#world = ctx.get?.('world') ?? null;
      this.#updateListener(ctx);
      this.#updateSpace(rdt, now);
      this.#updateHitstop(ctx, rdt);
      this.#updateSwing(rdt, ctx, now);
      this.#updateIntensity(rdt, ctx, now);
      this.#updateFootsteps(rdt, ctx, now);
      this.#updateMonsters(ctx, now);
      this.#updateAmbient(ctx, now);
      this.music?.schedule(now);
    } catch (err) {
      this.#updateFailed = true;
      this.#failCount++;
      // Critical: a throw while the hitstop freeze is applied would otherwise
      // strand the graph mid-transform — music lowpassed to 620Hz, foley ducked
      // to 0.06, pitch bent down — with the restore branch unreachable because
      // this very method is what runs it. That is silence that outlives the
      // frame that caused it, and it is why "I hit a monster and the sound
      // went away" was survivable only by alt-tabbing.
      this.#safeRestore();
      this.#retryT = Math.min(8, 1.5 * this.#failCount);
      console.error(
        `[audio] update threw (${this.#failCount}), graph restored, retrying in ${this.#retryT.toFixed(1)}s:`,
        err,
      );
    }
  }

  /**
   * Put the mix back to a neutral, audible state. Safe to call at any time and
   * from any state — every parameter here is set to the value it would hold
   * with nothing happening.
   */
  #safeRestore() {
    if (!this.ac) return;
    const now = this.ac.currentTime;
    const set = (param, v, tc = 0.05) => {
      try {
        param.cancelScheduledValues(now);
        param.setTargetAtTime(v, now, tc);
      } catch { /* param detached */ }
    };
    try {
      this.#frozen = false;
      this.#bendRelease = 0;
      this.music?.setBend(0, 0.05);
      if (this.musicFilter) set(this.musicFilter.frequency, 20000, 0.05);
      if (this.foleyDuck) set(this.foleyDuck.gain, 1);
      if (this.musicDuck) set(this.musicDuck.gain, 1);
      if (this.reverbReturn) set(this.reverbReturn.gain, this.#reverbBase, 0.1);
      const cfg = this.#ctx?.config?.audio;
      if (this.sfxBus) set(this.sfxBus.gain, cfg?.sfxGain ?? 0.9);
      if (this.musicBus) set(this.musicBus.gain, cfg?.musicGain ?? 0.42);
      if (this.master) set(this.master.gain, cfg?.masterGain ?? 0.8);
    } catch (err) {
      console.error('[audio] safeRestore failed:', err);
    }
  }

  /** Observable state — #updateFailed is private and was invisible to tests. */
  diagnostics() {
    const gv = (n) => (n?.gain ? n.gain.value : null);
    return {
      state: this.ac?.state ?? 'none',
      ready: !!this.ready,
      updateFailed: this.#updateFailed,
      failCount: this.#failCount,
      retryIn: +this.#retryT.toFixed(2),
      frozen: this.#frozen,
      master: gv(this.master), sfx: gv(this.sfxBus), music: gv(this.musicBus),
      voice: gv(this.voiceBus), musicDuck: gv(this.musicDuck), foleyDuck: gv(this.foleyDuck),
      musicFilterHz: this.musicFilter?.frequency?.value ?? null,
    };
  }

  #updateListener(ctx) {
    const cam = ctx.camera;
    if (!cam) return;
    // getWorldPosition refreshes the camera's ancestors too, so matrixWorld
    // below is guaranteed current even though camera.lateUpdate runs after us
    cam.getWorldPosition(_pos);
    this.#listenerPos.copy(_pos);

    const l = this.ac.listener;
    const e = cam.matrixWorld.elements;
    // three's camera looks down -Z; matrix column 2 is +Z (backwards)
    const fx = -e[8], fy = -e[9], fz = -e[10];
    const ux = e[4], uy = e[5], uz = e[6];
    const t = this.ac.currentTime;

    if (l.positionX) {
      // 20ms smoothing: a camera that snaps (shake, collision push-out) would
      // otherwise Doppler-zip the whole mix
      l.positionX.setTargetAtTime(_pos.x, t, 0.02);
      l.positionY.setTargetAtTime(_pos.y, t, 0.02);
      l.positionZ.setTargetAtTime(_pos.z, t, 0.02);
      l.forwardX.setTargetAtTime(fx, t, 0.02);
      l.forwardY.setTargetAtTime(fy, t, 0.02);
      l.forwardZ.setTargetAtTime(fz, t, 0.02);
      l.upX.setTargetAtTime(ux, t, 0.05);
      l.upY.setTargetAtTime(uy, t, 0.05);
      l.upZ.setTargetAtTime(uz, t, 0.05);
    } else {
      l.setPosition(_pos.x, _pos.y, _pos.z);
      l.setOrientation(fx, fy, fz, ux, uy, uz);
    }
  }

  /**
   * Where the listener is standing, expressed as a reverb.
   *
   * One number does all of it: `openness`, 1 in the middle of the field and 0
   * pressed against the boundary stones. Out in the open the early reflections
   * are late, sparse and dull, and there is barely any tail — a field under an
   * open sky returns almost nothing. Walk to the edge and the near tap bank
   * comes up, the far one drops, and the tail thickens and brightens, because
   * now there is four and a half metres of stone half a metre from your ear.
   *
   * Smoothed over about a second and only re-scheduled on a real change: this
   * runs every frame and a setTargetAtTime per param per frame is 300 pointless
   * automation events a second.
   */
  #updateSpace(dt, now) {
    const world = this.#world;
    const lim = world?.wallLimit ?? world?.arenaRadius ?? 21;
    const p = this.#listenerPos;
    const target = clamp((lim - Math.hypot(p.x, p.z)) / 7, 0, 1);
    this.#openness += (target - this.#openness) * clamp(dt * 1.6, 0, 1);

    const o = this.#openness;
    if (Math.abs(o - this.#appliedOpen) < 0.035) return;
    this.#appliedOpen = o;
    const tc = 0.45;
    this.nearEarly.out.gain.setTargetAtTime(lerp(1.05, 0.18, o), now, tc);
    this.farEarly.out.gain.setTargetAtTime(lerp(0.30, 0.95, o), now, tc);
    if (!this.#frozen) {
      this.lateGain.gain.setTargetAtTime(lerp(0.66, 0.30, o), now, tc);
      this.lateDamp.frequency.setTargetAtTime(lerp(5000, 2800, o), now, tc);
    }
  }

  /**
   * Freeze-frames you can hear. During hitstop the score drops a quarter-tone
   * flat and loses its top end, then snaps back slightly sharp on release —
   * the same trick a tape stop uses, at a scale of 60 milliseconds.
   */
  #updateHitstop(ctx, dt) {
    const frozen = (ctx.clock.timeScale ?? 1) < 0.5;
    const now = this.ac.currentTime;

    if (frozen && !this.#frozen) {
      this.#frozen = true;
      this.music?.setBend(-160, 0.012);
      this.musicFilter.frequency.cancelScheduledValues(now);
      this.musicFilter.frequency.setTargetAtTime(620, now, 0.012);
      this.reverbReturn.gain.setTargetAtTime(this.#reverbBase * 1.55, now, 0.02);
      // Cut the small stuff dead for the duration of the freeze. A frozen frame
      // with footsteps and prop rattle still running underneath it doesn't read
      // as a freeze at all — silence around the impact is what sells it.
      if (this.foleyDuck) {
        this.foleyDuck.gain.cancelScheduledValues(now);
        this.foleyDuck.gain.setTargetAtTime(0.06, now, 0.008);
      }
    } else if (!frozen && this.#frozen) {
      this.#frozen = false;
      this.music?.setBend(45, 0.02);      // overshoot sharp, then settle
      this.#bendRelease = 0.11;
      this.musicFilter.frequency.setTargetAtTime(20000, now, 0.09);
      this.reverbReturn.gain.setTargetAtTime(this.#reverbBase, now, 0.25);
      this.foleyDuck?.gain.setTargetAtTime(1, now, 0.09);
    }

    if (this.#bendRelease > 0) {
      this.#bendRelease -= dt;
      if (this.#bendRelease <= 0) this.music?.setBend(0, 0.06);
    }
  }

  /**
   * Releases the armed whoosh when the stick tip reaches speed, and scales the
   * sound by how fast it's actually going. Measuring the transform instead of
   * trusting the combo index means a swing that anim decides to wind up slowly
   * gets a slow whoosh for free, and the sound lands on the frame the stick
   * moves rather than the frame the button was pressed.
   */
  #updateSwing(dt, ctx, now) {
    const s = this.#swing;
    const player = ctx.get?.('combat')?.player;
    const stick = player?.stick;

    let speed = 0;
    if (stick) {
      stick.getWorldPosition(_stick);
      if (this.#stickTracked && dt > 1e-4) speed = _stick.distanceTo(this.#stickPrev) / dt;
      this.#stickPrev.copy(_stick);
      this.#stickTracked = true;
    } else {
      this.#stickTracked = false;
    }

    if (!s.armed) return;
    // 5 m/s at the tip is comfortably past "moving into position"
    const moving = speed > 5;
    if (!moving && now < s.deadline) return;

    s.armed = false;
    this.#reset(player?.pos ?? null);
    this.#o.heavy = s.heavy;
    this.#o.speed = moving
      ? clamp((speed - 4) / 18, 0.15, 1)
      : (s.heavy ? 0.55 : lerp(0.55, 1.0, s.index / 3));  // no rig yet: fall back to the combo step
    this.play('whoosh', this.#o);
  }

  #updateIntensity(dt, ctx, now) {
    // decay the running "how violent is it right now" accumulator
    this.#heat = Math.max(0, this.#heat - dt * 0.19);

    // pressure from live monsters: count and proximity, both matter
    let pressure = 0;
    const monsters = ctx.get?.('ai')?.monsters;
    const player = ctx.get?.('combat')?.player;
    if (monsters) {
      let alive = 0, near = 0;
      for (let i = 0; i < monsters.length; i++) {
        const m = monsters[i];
        if (!m || m.alive === false) continue;
        alive++;
        if (player?.pos && m.pos?.distanceToSquared && m.pos.distanceToSquared(player.pos) < 100) near++;
      }
      pressure = clamp(alive / 6, 0, 1) * 0.55 + clamp(near / 3, 0, 1) * 0.4;
    }

    let target = Math.max(this.#heat, pressure);
    if (now < this.#extIntensityUntil) target = Math.max(target, this.#extIntensity);
    if (this.#musicMuted) target = 0;

    // asymmetric: the score should arrive fast and leave slowly, or it pumps
    const rate = target > this.#intensity ? 1.9 : 0.32;
    this.#intensity += (target - this.#intensity) * clamp(dt * rate, 0, 1);
    this.music?.setIntensity(this.#intensity);

    // Open the score's tone with the fight. sqrt so most of the movement
    // happens in the calm half of the range, where it's actually noticeable.
    const cut = lerp(1500, 18000, Math.sqrt(clamp(this.#intensity, 0, 1)));
    // Only re-schedule on a real change: a setTargetAtTime every frame is 60
    // pointless automation events a second on a param nobody is reading fast.
    if (Math.abs(cut - this.#toneCut) > this.#toneCut * 0.04) {
      this.#toneCut = cut;
      this.musicTone.frequency.setTargetAtTime(cut, now, 0.55);
    }
  }

  /**
   * Ambient one-shots at irregular intervals. The interval is deliberately
   * unrounded and re-rolled every time: anything periodic — even at 8 seconds —
   * gets noticed within a minute, and then it is a loop rather than a place.
   * Gusts thin out as the fight escalates, because during a fight you would not
   * hear them anyway.
   */
  #updateAmbient(ctx, now) {
    if (now < this.#nextAmbient) return;
    if (this.#nextAmbient === 0) {           // first call: don't fire immediately
      this.#nextAmbient = now + this.#rng.range(3, 7);
      return;
    }
    this.#nextAmbient = now + this.#rng.range(5.5, 13) * lerp(1, 2.2, this.#intensity);
    if (this.#musicMuted) return;

    const r = this.#rng.next();
    const id = r < 0.55 ? 'amb_gust' : r < 0.85 ? 'amb_creak' : 'amb_caw';
    this.#reset(null);
    this.#o.gain = lerp(1, 0.35, this.#intensity);   // step back when it's busy
    this.#o.pan = this.#rng.range(-0.75, 0.75);
    this.play(id, this.#o);
    this.#o.pan = 0;
  }

  /**
   * Footsteps, if nobody else is producing them. anim owns the real cadence, so
   * this stands down the moment a footstep event arrives from anywhere.
   */
  #updateFootsteps(dt, ctx, now) {
    if (now < this.#extFootstepUntil) return;
    const player = ctx.get?.('combat')?.player;
    if (!player || player.state === 'dead' || player.grounded === false) return;

    const sp = clamp(player.speed01 ?? 0, 0, 1);
    if (sp < 0.06) { this.#stridePhase = 0.62; return; }

    this.#stridePhase += dt * lerp(1.5, 3.5, sp);
    if (this.#stridePhase < 1) return;
    this.#stridePhase -= 1;

    // Alternate feet. Nobody has two identical boots, and a stride where every
    // step is the same pitch is the single most obvious tell that footsteps are
    // being synthesized — the left/right pair is what the ear locks onto.
    this.#footLeft = !this.#footLeft;
    this.#reset(player.pos ?? null);
    this.#o.speed = sp;
    this.#o.surface = ctx.get?.('world')?.surfaceAt?.(player.pos) ?? 'dirt';
    this.#o.pitch = (this.#footLeft ? 1.045 : 0.958) * this.#rng.range(0.97, 1.035);
    this.#o.gain = this.#footLeft ? 1 : 0.92;
    this.play('footstep', this.#o);
  }

  /**
   * Creature reactions the AI hasn't voiced itself: a growl on the windup (the
   * player needs to hear a telegraph they're not looking at) and a bark when
   * something notices them.
   */
  #updateMonsters(ctx, now) {
    if (now < this.#extVoiceUntil) return;
    const monsters = ctx.get?.('ai')?.monsters;
    if (!monsters) return;

    for (let i = 0; i < monsters.length; i++) {
      const m = monsters[i];
      if (!m) continue;
      let st = this.#monsterState.get(m);
      if (!st) {
        st = { tele: 0, state: m.state, alive: false };
        this.#monsterState.set(m, st);
      }
      // first sight, or a pooled corpse coming back as a new monster
      if (m.alive !== false && st.alive === false) {
        this.#reset(m.pos ?? null);
        this.#o.kind = m.kind;
        this.play('monster_spawn', this.#o);
        st.state = m.state;
      }

      const tele = m.telegraph ?? 0;
      if (tele > 0.12 && st.tele <= 0.12 && m.alive !== false) {
        this.#reset(m.pos ?? null);
        this.#o.kind = m.kind;
        this.play('monster_attack', this.#o);
      }
      st.tele = tele;

      if (m.state !== st.state) {
        const s = String(m.state ?? '');
        if (m.alive !== false && (s === 'chase' || s === 'alert' || s === 'notice' || s === 'aggro')) {
          this.#reset(m.pos ?? null);
          this.#o.kind = m.kind;
          this.play('monster_notice', this.#o);
        }
        st.state = m.state;
      }
      st.alive = m.alive;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* mixing helpers                                                          */
  /* ---------------------------------------------------------------------- */

  /** Duck the music bus. `amount` 0..1 of full attenuation. */
  #duck(amount, attack = 0.012, release = 0.3) {
    this.#duckParam(this.musicDuck?.gain, amount, attack, release, 0.9);
    this.#duckParam(this.musicWetGate?.gain, amount, attack, release, 0.9);
  }

  /** Duck the foley bus — steps, props, dust — under an impact. */
  #duckFoley(amount, release = 0.3) {
    this.#duckParam(this.foleyDuck?.gain, amount, 0.006, release, 0.75);
  }

  #duckParam(p, amount, attack, release, maxAmount) {
    if (!this.ac || !p) return;
    const now = this.ac.currentTime;
    const target = 1 - clamp(amount, 0, maxAmount);
    // hold the *current* value first, otherwise a second hit during a release
    // ramp jumps the gain and clicks
    if (p.cancelAndHoldAtTime) p.cancelAndHoldAtTime(now);
    else { const v = p.value; p.cancelScheduledValues(now); p.setValueAtTime(v, now); }
    p.linearRampToValueAtTime(target, now + attack);
    p.setTargetAtTime(1, now + attack, release / 3);
  }

  /** 0..1 */
  setMasterVolume(v) {
    if (!this.ac) return;
    this.master.gain.setTargetAtTime(clamp(v, 0, 1.5), this.ac.currentTime, 0.05);
  }

  setMusicVolume(v) {
    if (!this.ac) return;
    const g = clamp(v, 0, 1.5);
    this.musicBus.gain.setTargetAtTime(g, this.ac.currentTime, 0.05);
    this.musicWetVol.gain.setTargetAtTime(g * 0.6, this.ac.currentTime, 0.05);
  }

  /**
   * ui/PauseMenu.js probes for this before falling back to poking `sfxBus.gain`
   * directly. Owning the setter keeps the bus topology ours to change.
   */
  setSfxVolume(v) {
    if (!this.ac) return;
    this.sfxBus.gain.setTargetAtTime(clamp(v, 0, 1.5), this.ac.currentTime, 0.05);
  }

  #wdT = 0;
  #wdFails = 0;

  /**
   * Keeps the AudioContext alive.
   *
   * A context can be suspended by things the page never sees: the OS taking
   * audio focus, an output-device change, Chrome throttling a window it thinks
   * is idle. Previously the ONLY resume path was the visibilitychange handler,
   * and the boot gesture handler disarms itself after the first press — so once
   * anything else suspended the context the game went permanently silent, and
   * the only cure was alt-tabbing away and back (which fired visibilitychange).
   *
   * Polling state is the reliable detector: `statechange` does not fire for
   * every transition across browsers, and reading `.state` is free.
   */
  #watchdog(dt) {
    // Test hook: tools/verify-audio-recovery.mjs --break disables recovery to
    // confirm the test actually detects the bug. Without a negative control a
    // passing test proves nothing.
    if (globalThis.__NO_WATCHDOG) return;
    this.#wdT -= dt;
    if (this.#wdT > 0) return;
    this.#wdT = 0.5;

    // Being suspended while hidden is correct — that is our own doing.
    if (document.hidden) return;
    if (this.ac.state === 'running') { this.#wdFails = 0; return; }

    this.ac.resume().then(
      () => { this.#wdFails = 0; },
      () => {
        // resume() is rejected when the browser wants a fresh user gesture.
        // Re-arm the boot handler so the next click or key press revives audio.
        if (++this.#wdFails >= 2) { this.#wdFails = 0; this.#armGesture(); }
      }
    );
  }

  /** Level of the recorded voice lines (kill line, death line). */
  setVoiceVolume(v) {
    if (!this.ac || !this.voiceBus) return;
    this.voiceBus.gain.setTargetAtTime(clamp(v, 0, 1.5), this.ac.currentTime, 0.05);
  }

  get intensity() { return this.#intensity; }

  dispose() {
    for (const u of this.#unsubs) u();
    this.#unsubs.length = 0;
    this.#disarmGesture();
    if (this.#visHandler) document.removeEventListener('visibilitychange', this.#visHandler);
    if (this.#wakeHandler) {
      for (const e of ['focus', 'pointerdown', 'keydown']) removeEventListener(e, this.#wakeHandler);
      document.removeEventListener('pointerlockchange', this.#wakeHandler);
    }
    this.music?.dispose();
    this.voice?.dispose();
    for (const n of this._ambience ?? []) { try { n.stop(); } catch { /* ignore */ } }
    this.#monsterState = new WeakMap();
    this.ready = false;
    this.ac?.close().catch(() => {});
    this.ac = null;
  }
}
