import { PERF } from './perfConfig.js';

const TIERS = ['low', 'medium', 'high'];

/**
 * The quality watchdog.
 *
 * Design rules, in priority order:
 *
 *  1. **Never oscillate.** The failure mode of every naive adaptive system is a
 *     four-second sawtooth between two tiers, which is far more distracting
 *     than simply running at the lower one. Four separate mechanisms prevent
 *     it: promotion needs *headroom* rather than merely passing; the promotion
 *     clock resets completely on any bad patch while the demotion clock only
 *     decays; every demotion from a tier makes the next promotion to it wait
 *     longer (10s, 35s, 60s); and a tier proven not to be the bottleneck is
 *     barred from being stepped down from again for a while.
 *
 *  2. **Never get stuck at the bottom.** "Headroom" cannot mean "p95 below
 *     12ms" on its own, because behind vsync every frame is quantised to the
 *     refresh interval — a machine with 3ms of work and one with 15ms both
 *     report 16.67ms, so neither can ever clear that bar and the first hitch of
 *     a session would pin the player at `low` for the rest of it. Where a GPU
 *     timer exists, headroom is *measured* (`work.valid`) and this stops being
 *     a judgement call. Where it does not, a locked stream that is missing
 *     nothing is accepted as evidence — weaker, and knowingly so.
 *
 *  3. **Never pay for nothing.** A step down costs the player pixels. After one
 *     lands we *check whether it worked*: if p95 did not measurably improve,
 *     the bottleneck was never the render tier — it is fill rate at this
 *     resolution, a CPU system, or a driver stall — and the step is reverted.
 *     Without this a machine that is CPU-bound walks all the way to `low`,
 *     stutters exactly as much as it did at `high`, and looks worse doing it.
 *     That is the single most common way adaptive quality makes a game worse.
 *
 *  4. **Never pop mid-swing.** A tier change rebuilds render targets and
 *     resizes the shadow map — a visible blink. Deferred until combat quietens
 *     down, unless the frametime is so bad that stuttering is worse than a
 *     blink (the emergency path), or the fight simply never lets up
 *     (`lullGraceSec`), because waiting forever is its own failure. *Reverting*
 *     a step is a tier change too and waits the same way — otherwise rule 3
 *     buys the player back their pixels by blinking at them a second time, five
 *     seconds after the first.
 *
 *     The emergency path measures the *short* window (`fastMean`/`fastMax`), not
 *     the 5-second percentiles: a median over 300 frames cannot move until 150
 *     of them are bad, which at 45ms a frame is nearly seven seconds — so keyed
 *     off p50 the "fast" path fired a second *later* than the ordinary one it
 *     exists to pre-empt. It now responds in about 1.4 seconds.
 *
 *  5. **Never degrade a machine that was coping.** Nothing fires during warmup,
 *     during the post-switch cooldown, or on a thin sample window — and a long
 *     stretch of stability forgives a recorded failure, so one bad minute does
 *     not pin the session at `low` for an hour.
 */
export class AdaptiveQuality {
  #statusKind = 0;      // 0 literal · 1 headroom · 2 not-the-bottleneck · 3 written-off
  #statusText = 'watching';
  #statusTier = '';
  #statusNum = 0;

  /** @param {(tier:string, reason:string)=>void} apply */
  constructor(apply) {
    this.apply = apply;
    this.tier = 'high';
    this.enabled = true;
    this.ceiling = 'high';

    this.overTime = 0;
    this.underTime = 0;
    this.emergencyTime = 0;
    this.cooldown = 0;
    this.stableTime = 0;
    this.deferredFor = 0;

    this.demotions = [0, 0, 0];   // per tier index: times we stepped down from it
    /** Seconds remaining during which stepping down from tier i is known futile. */
    this.futile = [0, 0, 0];
    /** How many times that verdict has been reached — each one triples the wait. */
    this.futileCount = [0, 0, 0];
    this.changes = 0;
    /** Measured GPU p95 + attributed CPU, ms. 0 when no GPU timer is available. */
    this.workMs = 0;
    this.lastChange = { from: null, to: null, reason: '', ago: Infinity };
    this.#say('watching');

    /** Post-demotion effectiveness check. */
    this.verify = null;   // { from, to, p95Before, elapsed }
    /** Short human-readable trail of what the controller did and why. */
    this.history = [];
  }

  get index() { return Math.max(0, TIERS.indexOf(this.tier)); }
  get ceilingIndex() { return Math.max(0, TIERS.indexOf(this.ceiling)); }

  /** Boot-time / manual set. Bypasses all the hysteresis machinery. */
  set(tier, reason) {
    const t = TIERS.includes(tier) ? tier : 'high';
    if (t === this.tier) return false;
    this.lastChange = { from: this.tier, to: t, reason, ago: 0 };
    this.#note(this.tier, t, reason);
    this.tier = t;
    this.cooldown = PERF.adaptive.cooldownSec;
    this.overTime = this.underTime = this.emergencyTime = 0;
    this.verify = null;
    this.apply(t, reason);
    return true;
  }

  /** Hard cap the controller will never promote past (weak GPU, mobile). */
  setCeiling(tier) {
    if (!TIERS.includes(tier)) return;
    this.ceiling = tier;
    if (this.index > this.ceilingIndex) this.set(tier, 'capability ceiling');
  }

  /**
   * @param {number} dt real seconds since the last call (unscaled by hitstop)
   * @param {FrameStats} stats
   * @param {boolean} hot true while a visible pop would be felt (combat)
   * @param {boolean} warm false during the boot grace period
   * @param {{valid:boolean, gpuP95:number, cpuMs:number}} [work] measured frame
   *        cost, when a GPU timer query is available. `valid === false` falls
   *        back to the vsync-inference path in full.
   * @returns {boolean} whether the tier changed
   */
  update(dt, stats, hot, warm, work = null) {
    this.lastChange.ago += dt;
    for (let i = 0; i < 3; i++) if (this.futile[i] > 0) this.futile[i] -= dt;

    // Measured frame cost, in ms, or 0 where no *trustworthy* GPU timer exists.
    // GPU p95 rather than mean: a tier must survive its worst frames, not its
    // average. Kept up to date on every path so the overlay reads the same
    // number the controller does, even while it is settling or pinned.
    const measured = work?.valid ? work.gpuP95 + work.cpuMs : 0;
    this.workMs = measured;
    // Script time, which is available on every machine and — unlike frametime —
    // is not quantised by the display. See the promotion block below.
    const cpu = work?.cpuMs ?? 0;

    if (this.cooldown > 0) {
      // Frames measured across a target rebuild describe neither tier.
      this.cooldown -= dt;
      this.overTime = this.underTime = this.emergencyTime = 0;
      this.#say('settling');
      return false;
    }
    if (!this.enabled) { this.#say('manual'); return false; }
    if (!warm) { this.#say('warming up'); return false; }

    const A = PERF.adaptive;
    const { p95, p99 } = stats;

    // --- collapse detection, on the short window -----------------------------
    // Deliberately evaluated before the percentile sample gate. `minSamples` is
    // 90 frames, which is a second and a half at 60fps but four seconds at the
    // frametimes that constitute an emergency — so gating the emergency path on
    // it would make the fast path the slow one. The short window has its own,
    // much smaller quorum.
    if (stats.fastCount >= A.minFastSamples
        && stats.fastMean > A.emergencyMean && stats.fastMax > A.emergencyPeak) {
      this.emergencyTime += dt;
    } else {
      this.emergencyTime = Math.max(0, this.emergencyTime - dt);
    }
    const emergency = this.emergencyTime >= A.emergencyFor;

    if (!emergency && stats.count < A.minSamples) { this.#say('sampling'); return false; }

    // --- did the last step down actually buy anything? -----------------------
    if (this.verify) {
      this.verify.elapsed += dt;
      if (this.verify.elapsed >= A.verifySec) {
        // Reverting is a tier change like any other — the same render-target
        // rebuild, the same visible blink. Handing the pixels back is not worth
        // a second pop in the middle of the swing that the first one interrupted,
        // so the verdict waits for the same lull a demotion would, and is
        // subject to the same grace so a relentless fight cannot stall it.
        if (hot && !emergency && this.deferredFor < A.lullGraceSec) {
          this.deferredFor += dt;
          this.#say('holding the verdict until the fight breathes');
          return false;
        }
        // Judge the step against whatever the display lets us observe. Behind
        // vsync a demotion that halves GPU cost shows *zero* p95 improvement,
        // so scoring it on p95 would revert every genuinely effective step and
        // sawtooth on exactly the machines the controller exists to help.
        const useWork = measured > 0 && this.verify.workBefore > 0;
        const before = useWork ? this.verify.workBefore : this.verify.p95Before;
        const after = useWork ? measured : p95;
        const gain = (before - after) / Math.max(0.001, before);
        const from = this.verify.from;
        const to = this.verify.to;
        this.verify = null;
        if (gain < A.verifyGain) {
          // The render tier was not the bottleneck. Stop trying this lever, and
          // wait three times as long before trying again each time the answer
          // comes back the same — probing every 45s forever is its own sawtooth.
          const fi = TIERS.indexOf(from);
          const n = this.futileCount[fi]++;
          this.futile[fi] = Math.min(A.futileMaxSec, A.futileSec * Math.pow(3, n));
          this.demotions[fi] = Math.max(0, this.demotions[fi] - 1);
          this.deferredFor = 0;
          // During an actual collapse, a second blink costs more than the pixels
          // are worth; keep the lower tier but stop stepping further down.
          if (emergency) {
            this.#tierStatus(2, from);
            return false;
          }
          this.#change(from, `${to} bought only ${(gain * 100).toFixed(0)}% — not the bottleneck`);
          return true;
        }
        this.#note(from, to, `confirmed: ${useWork ? 'gpu+cpu' : 'p95'} ${before.toFixed(1)} → ${after.toFixed(1)}ms`);
      } else {
        this.#say('checking the step down helped');
        return false;
      }
    }

    // --- accumulate evidence -------------------------------------------------
    if (p95 > A.demoteP95) this.overTime += dt;
    // Decay rather than reset: a machine that is over budget half the time is
    // still failing, and a hard reset would let it hide behind brief recoveries.
    else this.overTime = Math.max(0, this.overTime - dt * 0.75);

    // Headroom, by the strongest measure this machine makes available.
    //
    //  1. Measured — a GPU timer query gives real nanoseconds, so "is there room
    //     for the next tier?" is arithmetic. This is authoritative wherever it
    //     exists and both inferences below are skipped.
    //  2. Uncapped frametime — honest, but only observable when the stream is
    //     not vsync-locked, which on a shipped game it almost always is.
    //  3. Locked stream, nothing dropped — the weakest of the three, and on its
    //     own too weak: it cannot tell a machine with 13ms to spare from one
    //     sitting exactly on the boundary of the next tier, which is precisely
    //     the machine that must not be promoted. So it is paired with a *veto*
    //     on script time. `cpuMs` is wall time actually spent inside the update
    //     hooks; nothing about the display quantises it, and when the GPU is
    //     saturated the driver's back-pressure shows up there too, as blocking
    //     inside `render`. It cannot prove headroom exists — but it can prove
    //     headroom does not, and refusing to promote on that is exactly the
    //     conservatism the inference was missing.
    let headroom;
    if (measured > 0) {
      headroom = measured <= PERF.budgetMs * A.promoteWorkFrac && stats.hitches === 0;
      // Measured over-spend is grounds to abandon a promotion watch outright
      // rather than merely not advancing it — vsync will keep p95 looking fine
      // right up until the moment it doesn't.
      if (measured > PERF.budgetMs * A.workOverFrac) this.underTime = 0;
    } else {
      const roomToSpend = cpu <= 0 || cpu <= PERF.budgetMs * A.promoteWorkFrac;
      const uncappedHeadroom = p95 < A.promoteP95 && p99 < A.promoteP99;
      const lockedHeadroom = p95 <= A.promoteLockedP95 && p99 <= A.promoteLockedP99
        && stats.hitches === 0;
      headroom = (uncappedHeadroom || lockedHeadroom) && roomToSpend;
      if (cpu > PERF.budgetMs * A.workOverFrac) this.underTime = 0;
    }
    if (headroom) this.underTime += dt;
    else this.underTime = 0;   // asymmetric on purpose — this is the hysteresis

    // Stability forgives strikes: an hour-long session should not be judged
    // forever by the ninety seconds a video call was running behind it.
    if (p95 < A.demoteP95) {
      this.stableTime += dt;
      if (this.stableTime >= A.strikeDecaySec) {
        this.stableTime = 0;
        for (let i = 0; i < 3; i++) if (this.demotions[i] > 0) { this.demotions[i]--; break; }
      }
    } else {
      this.stableTime = 0;
    }

    // --- demote --------------------------------------------------------------
    const idx = this.index;
    const sustained = this.overTime >= A.demoteFor;

    if (idx > 0 && (emergency || sustained)) {
      if (this.futile[idx] > 0) {
        // Already proven that stepping down from here changes nothing.
        this.#tierStatus(2, this.tier);
        return false;
      }
      // Hold a cosmetic pop until the fight breathes — but only for so long.
      if (hot && !emergency && this.deferredFor < A.lullGraceSec) {
        this.deferredFor += dt;
        this.#say('waiting for a lull');
        return false;
      }
      this.deferredFor = 0;
      this.demotions[idx]++;
      const to = TIERS[idx - 1];
      const why = emergency
        ? `p99 ${p99.toFixed(1)}ms`
        : `p95 ${p95.toFixed(1)}ms for ${this.overTime.toFixed(1)}s`;
      // Clock starts after the cooldown, because `update` returns early while
      // the cooldown runs — so this measures verifySec of *judged* frames.
      this.verify = { from: this.tier, to, p95Before: p95, workBefore: measured, elapsed: 0 };
      this.#change(to, why);
      return true;
    }
    this.deferredFor = Math.max(0, this.deferredFor - dt);

    // --- promote -------------------------------------------------------------
    const nextIdx = idx + 1;
    if (nextIdx <= this.ceilingIndex && nextIdx < TIERS.length) {
      const priorFailures = this.demotions[nextIdx];
      if (priorFailures >= A.maxDemotionsPerTier) {
        this.#tierStatus(3, TIERS[nextIdx]);
        return false;
      }
      // Each failed attempt at a tier multiplies the patience required before
      // trying it again: 10s, 35s, 60s. Three strikes and it is written off,
      // and even the strike-decay path back in has to clear the 60s bar — so a
      // machine sitting exactly on the edge of a tier re-probes it about once
      // every four minutes rather than sawtoothing every thirty seconds.
      const need = Math.min(A.promoteMaxSec, A.promoteBaseSec * (1 + 2.5 * priorFailures));
      if (this.underTime >= need && !hot) {
        const why = measured > 0
          ? `${measured.toFixed(1)}ms of measured work for ${this.underTime | 0}s`
          : `p95 ${p95.toFixed(1)}ms for ${this.underTime | 0}s`;
        this.#change(TIERS[nextIdx], why);
        return true;
      }
      // Formatted lazily: this branch runs every frame during a promotion
      // watch, and building the string here would allocate 60 times a second
      // for a HUD that reads it five times a second.
      if (this.underTime > 0.5) this.#tierStatus(1, TIERS[nextIdx], (this.underTime / need * 100) | 0);
      else this.#say('watching');
      return false;
    }

    this.#say(this.overTime > 0.3 ? 'under pressure' : 'watching');
    return false;
  }

  #change(to, reason) {
    const from = this.tier;
    this.tier = to;
    this.changes++;
    this.lastChange = { from, to, reason, ago: 0 };
    this.cooldown = PERF.adaptive.cooldownSec;
    this.overTime = this.underTime = this.emergencyTime = 0;
    this.stableTime = 0;
    this.#say(TIERS.indexOf(to) < TIERS.indexOf(from) ? 'stepped down' : 'stepped up');
    this.#note(from, to, reason);
    this.apply(to, reason);
  }

  /**
   * Status is a *view*, not state. `update` runs 60 times a second and several
   * of its branches want a parameterised sentence; building those eagerly would
   * allocate a string per frame forever, for a panel that samples at 5Hz and is
   * usually not even open. So the branches record a code and the string is
   * assembled on read.
   */
  get status() {
    switch (this.#statusKind) {
      case 1: return `headroom ${this.#statusNum}% to ${this.#statusTier}`;
      case 2: return 'the render tier is not the bottleneck';
      case 3: return `${this.#statusTier} written off`;
      default: return this.#statusText;
    }
  }

  /** A constant sentence. String literals are interned — this allocates nothing. */
  #say(text) { this.#statusKind = 0; this.#statusText = text; }

  #tierStatus(kind, tier, num = 0) {
    this.#statusKind = kind;
    this.#statusTier = tier;
    this.#statusNum = num;
  }

  #note(from, to, reason) {
    this.history.push({ from, to, reason });
    if (this.history.length > 8) this.history.shift();
  }

  /** One-line human summary for the overlay. */
  describe() {
    const c = this.lastChange;
    if (!c.to) return `${this.tier} · ${this.status}`;
    const dir = TIERS.indexOf(c.to) < TIERS.indexOf(c.from ?? c.to) ? '↓' : '↑';
    return `${this.tier} · ${dir}${c.from ?? '?'} ${c.ago < 90 ? `${c.ago | 0}s ago` : 'earlier'} (${c.reason})`;
  }
}

export const QUALITY_TIER_ORDER = TIERS;
