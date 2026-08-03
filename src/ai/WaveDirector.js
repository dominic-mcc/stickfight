import * as THREE from 'three';
import { KIND, KINDS, KIND_LIST } from './Kinds.js';

/**
 * Wave pacing and composition.
 *
 * Rules the pacing follows:
 *  - Waves escalate by *budget*, not by count, so later waves get scarier
 *    monsters rather than just more blobs.
 *  - A hard cap on simultaneous monsters, with the rest drip-fed as the pack
 *    thins. Twelve on screen at once is noise; six that keep getting replaced
 *    is pressure.
 *  - Every spawn is spaced out in time and in space, and always away from the
 *    player. Nothing materialises behind your shoulder.
 *  - A breather between waves. The gap is where the player exhales.
 */

const FIRST_DELAY = 2.4;
const WAVE_GAP = 4.2;
const SPAWN_SPACING = 0.42;

export class WaveDirector {
  constructor(sys, rng) {
    this.sys = sys;
    this.rng = rng;
    this.wave = 0;
    this.phase = 'warmup';       // warmup | spawning | fighting | breather
    this.timer = FIRST_DELAY;
    this.queue = [];
    this.spawnTimer = 0;
    this.points = [];
    this._fallback = [];
    for (let i = 0; i < 10; i++) this._fallback.push(new THREE.Vector3());
  }

  reset() {
    this.wave = 0;
    this.phase = 'warmup';
    this.timer = FIRST_DELAY;
    this.queue.length = 0;
  }

  update(dt, s) {
    switch (this.phase) {
      case 'warmup':
      case 'breather':
        this.timer -= dt;
        if (this.timer <= 0) this.#begin(s);
        break;

      case 'spawning': {
        this.spawnTimer -= dt;
        const cap = this.#cap();
        if (this.spawnTimer <= 0 && this.sys.aliveCount < cap && this.queue.length) {
          const kind = this.queue.pop();
          this.#spawn(kind, s);
          this.spawnTimer = SPAWN_SPACING;
        }
        if (!this.queue.length) this.phase = 'fighting';
        break;
      }

      case 'fighting':
        if (this.sys.aliveCount === 0) {
          this.sys.emitWaveClear(this.wave);
          this.phase = 'breather';
          this.timer = WAVE_GAP;
        }
        break;
    }
  }

  /**
   * Hard ceiling on simultaneous monsters. This is a *rendering* budget as much
   * as a design one: a code-built monster costs 15-22 draw calls, and the whole
   * frame has 150 to spend. Five is also the point where the ring around the
   * player still reads as individuals rather than as a wall — measured on
   * screen, not guessed.
   */
  #cap() { return Math.min(5, 3 + Math.floor(this.wave * 0.5)); }

  #begin(s) {
    this.wave++;
    this.#compose(this.wave);
    this.#refreshPoints();
    this.phase = 'spawning';
    this.spawnTimer = 0.25;
    this.sys.emitWaveStart(this.wave, this.queue.length);
  }

  /**
   * Budget-based composition. Cheap monsters fill the gaps left after the
   * expensive ones are bought, so a wave always ends up with a mix of tempos
   * rather than five identical things.
   */
  #compose(wave) {
    const q = this.queue;
    q.length = 0;
    let budget = 2.2 + wave * 1.85;

    // buy from the most expensive unlocked kind downward, with a bit of noise
    const affordable = [];
    for (let pass = 0; pass < 40 && budget > 0.9; pass++) {
      affordable.length = 0;
      for (const k of KIND_LIST) {
        const def = KINDS[k];
        if (wave < def.minWave || def.cost > budget) continue;
        affordable.push(k);
      }
      if (!affordable.length) break;
      // bias toward expensive picks early in the wave so the heavies show up
      const biasExpensive = pass < 2 && wave >= 3;
      let pick;
      if (biasExpensive) {
        pick = affordable[affordable.length - 1];
      } else {
        pick = affordable[this.rng.int(0, affordable.length - 1)];
      }
      // never more than two barons in a wave — one is a fight, three is a wall
      if (pick === KIND.BARON && q.filter((x) => x === KIND.BARON).length >= 2) {
        pick = affordable[0];
      }
      q.push(pick);
      budget -= KINDS[pick].cost;
      if (q.length >= 14) break;
    }
    if (q.length < 2) { q.push(KIND.RUNT); q.push(KIND.RUNT); }

    // shuffle so the drip-feed order isn't sorted by cost
    for (let i = q.length - 1; i > 0; i--) {
      const j = this.rng.int(0, i);
      const t = q[i]; q[i] = q[j]; q[j] = t;
    }
  }

  /**
   * Spawn markers come from the world subsystem when it exists. If it doesn't
   * yet (or spawns none), fall back to a ring — the game must still be
   * playable with half the subsystems missing.
   */
  #refreshPoints() {
    const raw = this.sys.ctx.get('world')?.spawnPoints;
    this.points.length = 0;
    if (Array.isArray(raw) && raw.length) {
      for (const p of raw) {
        const v = p?.isVector3 ? p : (p?.position?.isVector3 ? p.position : null);
        if (v) this.points.push(v);
        else if (p && typeof p.x === 'number') { this.points.push(p); }
      }
    }
    if (this.points.length) return;
    const r = (this.sys.arenaRadius) * 0.76;
    for (let i = 0; i < this._fallback.length; i++) {
      const a = (i / this._fallback.length) * Math.PI * 2 + 0.31;
      this._fallback[i].set(Math.cos(a) * r, 0, Math.sin(a) * r);
      this.points.push(this._fallback[i]);
    }
  }

  /** Picks the marker that is far from the player but not the same one twice. */
  #spawn(kind, s) {
    if (!this.points.length) this.#refreshPoints();
    let best = null, bestScore = -Infinity;
    for (let i = 0; i < this.points.length; i++) {
      const p = this.points[i];
      let score = this.rng.range(0, 3.5);
      if (s.playerPos) {
        const d = Math.hypot(p.x - s.playerPos.x, p.z - s.playerPos.z);
        // sweet spot: comfortably off-screen-ish but not across the arena
        score += d > 8 ? 6 - Math.abs(d - 12) * 0.25 : d * 0.2;
      }
      if (i === this.lastPoint) score -= 4;
      if (score > bestScore) { bestScore = score; best = i; }
    }
    this.lastPoint = best;
    const p = this.points[best];
    const jx = this.rng.range(-1.1, 1.1);
    const jz = this.rng.range(-1.1, 1.1);
    this.sys.spawn(kind, p.x + jx, p.z + jz);
  }
}
