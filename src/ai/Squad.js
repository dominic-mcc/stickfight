import { angleDelta, TAU } from './Util.js';

/**
 * Group coordination — the difference between "a crowd" and "a mob".
 *
 * Two mechanisms, both deliberately simple:
 *
 *  1. **Attack tokens.** At most one or two monsters may be winding up at any
 *     moment, and a global cadence timer stops two windups starting on the same
 *     frame. Everyone else has to circle. This is the single highest-leverage
 *     rule in the whole system: it means the player is never hit by something
 *     they had no chance to see, and the fight has a rhythm.
 *
 *  2. **Angular slots.** Each engaged monster owns an angle around the player.
 *     Slots repel each other, drift slowly (so the ring is always menacingly in
 *     motion), and are clamped near the monster's real angle so a slow monster
 *     never chases a slot it can't reach. Combined with positional separation
 *     this makes a pack surround you instead of queueing up behind one point.
 */
export class Squad {
  constructor(rng) {
    this.rng = rng;
    this.maxTokens = 1;
    this.tokensUsed = 0;
    this.cadence = 0;        // enforced gap between two windups starting
    this.engaged = 0;
  }

  reset() {
    this.tokensUsed = 0;
    this.cadence = 0;
  }

  /**
   * Runs before the brains each tick: retires tokens from anything that died or
   * stopped attacking, then hands out what's free to the best candidates.
   */
  /**
   * @param {THREE.Vector3|null} camPos the camera, so the ring can stay out of
   *   its way. See `_updateSlots`.
   */
  update(dt, list, playerPos, camPos = null) {
    this.cadence = Math.max(0, this.cadence - dt);
    this.camPos = camPos;

    let engaged = 0, held = 0;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!m.alive) { m.hasToken = false; m.wantToken = false; continue; }
      if (m.hasToken && !m.usingToken) m.hasToken = false;   // released by the brain
      if (m.hasToken) held++;
      if (m.engaged) engaged++;
    }
    this.engaged = engaged;
    // one attacker in a small fight, two once it's a proper brawl — three would
    // read as unfair no matter how good the telegraphs are
    this.maxTokens = engaged >= 4 ? 2 : 1;
    this.tokensUsed = held;

    if (!playerPos) return;
    this._updateSlots(dt, list, playerPos);

    // Accrued before the early-outs below: starvation matters most exactly when
    // every token is busy, which is when those early-outs fire.
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (m.alive && m.wantToken && !m.hasToken) m.starved = Math.min(6, m.starved + dt);
    }

    let free = this.maxTokens - held;
    if (free <= 0 || this.cadence > 0) return;

    // Linear best-candidate scan (no sort, no allocation). Priority is
    // closeness weighted by the kind's aggression, so the runt bullies its way
    // in and the baron waits for a real opening.
    while (free > 0) {
      let best = null, bestScore = -Infinity;
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m.alive || !m.wantToken || m.hasToken) continue;
        const dx = m.pos.x - playerPos.x, dz = m.pos.z - playerPos.z;
        const d = Math.sqrt(dx * dx + dz * dz);
        // Starvation dominates over time: without it the pushiest kind takes
        // every turn and the slower monsters read as scenery.
        const score = m.def.aggression * 4 - d * 0.6 + m.starved * 2.2;
        if (score > bestScore) { bestScore = score; best = m; }
      }
      if (!best) break;
      best.hasToken = true;
      best.usingToken = true;
      best.wantToken = false;
      best.starved = 0;
      free--;
      // Even with two tokens free, stagger the second windup — simultaneous
      // attacks from two directions are unreadable.
      this.cadence = 0.5;
      break;
    }
  }

  /**
   * Where the "surround the player" ring actually sits.
   *
   * Slots repel each other and drift, and — this is the part that stops the
   * fight being unwatchable — they are pushed out of the **camera wedge**: the
   * arc of the ring that lies between the lens and the player. A monster
   * standing there is one metre from a third-person camera, fills a third of the
   * frame, and hides the thing the player is actually trying to read. Real
   * action games move enemies out of that wedge; it is not the camera's job,
   * because only the AI knows where the pack is allowed to stand.
   *
   * `CAM_WEDGE` is deliberately narrow (±38°): widen it much further and the
   * pack stops surrounding, which is worse than the occlusion.
   */
  _updateSlots(dt, list, playerPos) {
    const n = Math.max(1, this.engaged);
    const minGap = Math.min(TAU / n, 1.15);

    const cam = this.camPos;
    let camAngle = 0, hasCam = false;
    if (cam) {
      const cx = cam.x - playerPos.x, cz = cam.z - playerPos.z;
      if (cx * cx + cz * cz > 0.25) { camAngle = Math.atan2(cz, cx); hasCam = true; }
    }
    const CAM_WEDGE = 0.66;

    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!m.alive || !m.engaged) continue;
      const cur = Math.atan2(m.pos.z - playerPos.z, m.pos.x - playerPos.x);
      if (!m.slotInit) { m.slotAngle = cur; m.slotInit = true; }

      // slow constant drift keeps the ring rotating; tangential speed is kept
      // roughly constant regardless of ring radius
      m.slotAngle += m.circleDir * (m.def.orbitSpeed * 0.28) / Math.max(1.5, m.def.ring) * dt;

      for (let j = 0; j < list.length; j++) {
        if (j === i) continue;
        const o = list[j];
        if (!o.alive || !o.engaged || !o.slotInit) continue;
        const d = angleDelta(m.slotAngle, o.slotAngle);
        const ad = Math.abs(d);
        if (ad < minGap) {
          // push apart, strength proportional to how crowded it is
          m.slotAngle -= Math.sign(d || 1) * (minGap - ad) * 1.8 * dt;
        }
      }

      // Out of the lens. Strength ramps up the deeper into the wedge the slot
      // is, so a monster drifting past the camera slides through rather than
      // being snapped, and one parked dead in front is evicted quickly.
      if (hasCam) {
        const d = angleDelta(camAngle, m.slotAngle);
        const ad = Math.abs(d);
        if (ad < CAM_WEDGE) {
          m.slotAngle += Math.sign(d || m.circleDir) * (CAM_WEDGE - ad) * 3.2 * dt;
        }
      }

      // never let the slot run more than ~50 degrees ahead of the monster
      const lead = angleDelta(cur, m.slotAngle);
      const maxLead = 0.9;
      if (Math.abs(lead) > maxLead) m.slotAngle = cur + Math.sign(lead) * maxLead;
      if (m.slotAngle > Math.PI) m.slotAngle -= TAU;
      else if (m.slotAngle < -Math.PI) m.slotAngle += TAU;
    }
  }

  /** Slot position for a monster, written into out.x/out.z. */
  slotPos(m, playerPos, out) {
    const r = m.def.ring;
    out.x = playerPos.x + Math.cos(m.slotAngle) * r;
    out.z = playerPos.z + Math.sin(m.slotAngle) * r;
    return out;
  }

  release(m) {
    m.usingToken = false;
    m.hasToken = false;
    m.wantToken = false;
  }
}
