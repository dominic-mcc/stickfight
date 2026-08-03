import * as THREE from 'three';
import { KIND } from './Kinds.js';
import * as S from './Steering.js';
import {
  clamp, clamp01, lerp, damp, smoothstep, easeOutCubic, easeInCubic,
  easeInQuart, easeOutBack, wobble, noise1, Spring1, TAU,
} from './Util.js';

/**
 * Monster brains: one shared state machine, five sets of personality hooks.
 *
 * The shared machine owns the states every monster needs (idle, wander, the
 * comedic double-take, approach, circle, telegraph, attack, recover, stagger,
 * flee, gloat, die). Each kind supplies:
 *
 *   enter(m, s, state, prev)  — react to a transition
 *   telegraph(m, s, p)        — windup pose, p = 0..1
 *   attack(m, s, t)           — the swing itself, t = seconds into it
 *   states: { extra }         — kind-only states (skid, trip, stuck, restack)
 *   animate(m, dt, s)         — procedural pose, runs per frame
 *   death(m, dt, s)           — corpse flair
 *
 * Timing rule followed everywhere: anticipation is long and obvious, the strike
 * itself is fast, the recovery is longer than feels "fair" — that recovery is
 * the player's reward for reading the telegraph.
 */

const _slot = new THREE.Vector3();

const ENGAGED = new Set(['approach', 'circle', 'commit', 'telegraph', 'attack', 'recover',
  'skid', 'stuck', 'restack', 'stagger', 'feint', 'trip']);
/** States that hold on to an attack token. */
const TOKEN_STATES = new Set(['commit', 'telegraph', 'attack', 'recover', 'skid', 'stuck', 'restack']);

export function setState(m, name, s) {
  const prev = m.state;
  m.state = name;
  m.stateTime = 0;
  m.engaged = ENGAGED.has(name);
  // Leaving the attack chain always hands the token back — including via
  // stagger, so hitting a winding-up monster genuinely opens the door for it.
  if (!TOKEN_STATES.has(name) && m.usingToken) s?.squad.release(m);
  ENTER[name]?.(m, s, prev);
  BRAINS[m.kind]?.enter?.(m, s, name, prev);
}

export function think(m, s) {
  m.stateTime += s.fdt;
  m.turnScale = 1;
  m.driven = false;
  // Re-asserted every tick by tryEngage. If it were sticky, a monster that had
  // wanted to attack once would keep winning tokens it can no longer use, and
  // the quieter kinds would never get a turn.
  m.wantToken = false;
  m.attackCd = Math.max(0, m.attackCd - s.fdt);
  const fn = STATES[m.state] ?? BRAINS[m.kind]?.states?.[m.state] ?? STATES.idle;
  fn(m, s);
}

// --- shared helpers ---------------------------------------------------------

function distPlayer(m, s) {
  return s.playerPos ? S.distTo(m, s.playerPos.x, s.playerPos.z) : Infinity;
}

function facePlayer(m, s, rate = 1) {
  if (s.playerPos) m.faceYaw = S.yawTo(m, s.playerPos.x, s.playerPos.z);
  m.turnScale = rate;
}

function pickWander(m, s) {
  const a = s.rng.next() * TAU;
  const r = s.rng.range(2, s.arenaR * 0.75);
  m.wanderX = Math.cos(a) * r;
  m.wanderZ = Math.sin(a) * r;
}

function checkNotice(m, s) {
  if (!s.playerPos || s.playerDead) return false;
  if (distPlayer(m, s) > m.def.noticeRadius) return false;
  setState(m, 'notice', s);
  return true;
}

/**
 * Shared entry to the attack chain.
 *
 * A monster asks for a token from well outside its own reach — it circles at
 * `ring`, which is deliberately further out than `attackRange`, so without this
 * the pack would orbit forever and never commit. Once it holds the token it
 * closes the gap in `commit`, and only then winds up.
 */
function tryEngage(m, s, d) {
  if (m.attackCd > 0 || s.playerDead) return false;
  if (d > Math.max(m.def.attackRange, m.def.ring) * 1.45) return false;
  m.wantToken = true;
  if (!m.hasToken) return false;
  setState(m, d <= m.def.attackRange ? 'telegraph' : 'commit', s);
  return true;
}

/**
 * The visible half of the attack-token system. Without this the queue is
 * invisible and the fight reads as "monsters attack at random"; with it you can
 * watch the turn get handed around the ring.
 */
function tokenPop(m, s) {
  m.anim.eyePop.impulse(13);
  m.anim.squash.impulse(9);
  m.bangT = 0.42;
  m.bangHot = true;
  if (m.parts.bang) m.parts.bang.userData.mat.color.set('#ff6a2c');
  s?.sys.sfx('mon_alert', m.pos, m.pitch * 0.95, 0.5);
}

// --- shared states ----------------------------------------------------------

const ENTER = {
  notice(m, s) {
    m.noticeShown = false;
    m.bangHot = false;
    if (m.parts.bang) m.parts.bang.userData.mat.color.set(m.bangColor);
    m.anim.eyePop.impulse(9);
    s?.sys.sfx('mon_notice', m.pos, m.pitch * 1.05, 0.6);
  },
  /**
   * "My turn." Winning the attack token is the single most important thing the
   * player needs to be able to see, because it is what makes a pack of seven
   * feel fair. It gets its own beat: a hop, eyes out on stalks, and the
   * exclamation mark in an angry colour.
   */
  commit(m, s) {
    tokenPop(m, s);
  },
  telegraph(m, s, prev) {
    m.telegraph = 0;
    m.hitDone = false;
    if (prev !== 'commit') tokenPop(m, s);
    s?.sys.sfx('mon_charge', m.pos, m.pitch, 0.55);
  },
  attack(m, s) {
    m.hitDone = false;
    s?.sys.sfx('mon_attack', m.pos, m.pitch, 0.8);
  },
  recover(m, s) {
    m.attackCd = m.def.cooldown;
  },
  stagger(m, s) {
    m.telegraph = 0;
  },
  flee(m, s) {
    m.fledOnce = true;
    s?.sys.sfx('mon_flee', m.pos, m.pitch * 1.3, 0.6);
  },
  gloat(m, s) {
    m.gloatPhase = s ? s.rng.next() * TAU : 0;
    s?.sys.sfx('mon_taunt', m.pos, m.pitch * 1.1, 0.7);
  },
  feint(m, s) {
    s?.sys.sfx('mon_taunt', m.pos, m.pitch, 0.45);
  },
};

const STATES = {
  /** Rising out of the ground with a startled squeak. Never just appears. */
  spawn(m, s) {
    S.stop(m);
    if (m.stateTime >= m.spawnTime) {
      if (s.playerPos && distPlayer(m, s) < m.def.noticeRadius * 1.5) setState(m, 'notice', s);
      else { pickWander(m, s); setState(m, 'wander', s); }
    }
  },

  idle(m, s) {
    S.stop(m);
    if (checkNotice(m, s)) return;
    if (m.stateTime > m.idleFor) { pickWander(m, s); setState(m, 'wander', s); }
  },

  wander(m, s) {
    if (checkNotice(m, s)) return;
    const d = S.arrive(m, m.wanderX, m.wanderZ, m.def.wanderSpeed, 1.8);
    m.faceYaw = S.yawTo(m, m.wanderX, m.wanderZ);
    m.turnScale = 0.6;
    if (d < 0.7 || m.stateTime > 7) {
      m.idleFor = s.rng.range(0.7, 2.4);
      setState(m, 'idle', s);
    }
  },

  /**
   * The double-take. Freeze on the spot, then a hard head-snap and a "!" pop.
   * It costs the monster half a second of doing nothing, which is exactly the
   * point: the player gets to see it notice them.
   */
  notice(m, s) {
    S.stop(m);
    const p = m.stateTime / m.def.noticeTime;
    // beat 1: keep looking the wrong way. beat 2: snap around, eyes out on stalks
    if (p > 0.42) facePlayer(m, s, 2.4);
    if (!m.noticeShown && p > 0.4) {
      m.noticeShown = true;
      m.bangT = 0.55;
      m.anim.squash.impulse(7);
      s.sys.sfx('mon_alert', m.pos, m.pitch * 1.15, 0.75);
    }
    if (m.stateTime >= m.def.noticeTime) setState(m, 'approach', s);
  },

  approach(m, s) {
    if (!s.playerPos) { setState(m, 'idle', s); return; }
    if (s.playerDead) { setState(m, 'gloat', s); return; }
    const d = distPlayer(m, s);
    facePlayer(m, s, 1);

    if (!m.fledOnce && m.def.fleeBelow > 0 && m.health / m.maxHealth < m.def.fleeBelow) {
      setState(m, 'flee', s); return;
    }
    if (tryEngage(m, s, d)) return;
    if (d < m.def.ring * 1.15) { setState(m, 'circle', s); return; }
    if (d > m.def.noticeRadius * 1.8) { pickWander(m, s); setState(m, 'wander', s); return; }
    S.arrive(m, s.playerPos.x, s.playerPos.z, m.def.speed, 2.2, m.def.ring * 0.8);
  },

  /**
   * Circling is what the other monsters do while one attacks. They hold their
   * angular slot, keep facing the player, and occasionally feint so the ring
   * never looks like it's waiting for a turn.
   */
  circle(m, s) {
    if (!s.playerPos) { setState(m, 'idle', s); return; }
    if (s.playerDead) { setState(m, 'gloat', s); return; }
    const d = distPlayer(m, s);
    facePlayer(m, s, 0.85);

    if (!m.fledOnce && m.def.fleeBelow > 0 && m.health / m.maxHealth < m.def.fleeBelow) {
      setState(m, 'flee', s); return;
    }
    if (tryEngage(m, s, d)) return;
    if (d > m.def.ring * 2.0) { setState(m, 'approach', s); return; }

    s.squad.slotPos(m, s.playerPos, _slot);
    S.arrive(m, _slot.x, _slot.z, m.def.orbitSpeed, 1.4);
    // if the slot is basically reached, keep drifting tangentially rather than
    // standing still — a stationary ring looks like the AI switched off
    if (S.distTo(m, _slot.x, _slot.z) < 0.35) {
      S.orbit(m, s.playerPos.x, s.playerPos.z, m.def.ring, m.def.orbitSpeed * 0.55, m.circleDir);
    }

    // Impatience. A monster that has been waiting for its turn for a while
    // starts visibly fidgeting — a little hop, a huff. It costs nothing, and it
    // is the difference between a ring of enemies and a ring of statues.
    if (m.starved > 1.1) {
      m.fidgetT -= s.fdt;
      if (m.fidgetT <= 0) {
        m.fidgetT = s.rng.range(0.7, 1.5);
        m.anim.squash.impulse(-6 - m.starved);
        m.anim.eyePop.impulse(3);
        if (s.rng.chance(0.35)) s.sys.sfx('mon_taunt', m.pos, m.pitch * 1.2, 0.28);
      }
    }

    if (m.feintCd > 0) m.feintCd -= s.fdt;
    else if (d < m.def.ring * 1.35 && s.rng.chance(0.4 * s.fdt)) {
      m.feintCd = s.rng.range(2.5, 6);
      setState(m, 'feint', s);
    }
  },

  /**
   * Token in hand, walking in. Visibly different from circling: it stops
   * strafing and comes straight at you, which is the first half of the warning.
   */
  commit(m, s) {
    if (!s.playerPos || s.playerDead) { setState(m, 'circle', s); return; }
    const d = distPlayer(m, s);
    facePlayer(m, s, 1.25);
    S.arrive(m, s.playerPos.x, s.playerPos.z, m.def.speed * 1.1, 1.3, m.def.attackRange * 0.55);
    if (d <= m.def.attackRange * 0.94) { setState(m, 'telegraph', s); return; }
    // couldn't close (blocked, or the player kept running): give the token back
    if (m.stateTime > 3.0) { m.attackCd = 0.6; setState(m, 'circle', s); }
  },

  /** A fake lunge. Costs nothing, does nothing, keeps the player honest. */
  feint(m, s) {
    facePlayer(m, s, 1.6);
    const t = m.stateTime;
    if (t < 0.12) S.stop(m);
    else if (t < 0.3 && s.playerPos) S.seek(m, s.playerPos.x, s.playerPos.z, m.def.speed * 1.4);
    else S.stop(m);
    if (t > 0.55) setState(m, 'circle', s);
  },

  telegraph(m, s) {
    const p = clamp01(m.stateTime / m.def.telegraphTime);
    m.telegraph = p;
    // Turn rate drops hard during the windup: the monster commits to a
    // direction early so sidestepping actually works. Attacks that track you
    // through their own telegraph are why players stop trusting telegraphs.
    facePlayer(m, s, 0.28 * (1 - p * 0.7));
    S.stop(m);
    BRAINS[m.kind].telegraph?.(m, s, p);
    if (m.stateTime >= m.def.telegraphTime) setState(m, 'attack', s);
  },

  attack(m, s) {
    m.telegraph = Math.max(0, m.telegraph - s.fdt * 4);
    BRAINS[m.kind].attack?.(m, s, m.stateTime);
    if (m.stateTime >= m.def.attackTime) {
      const next = BRAINS[m.kind].afterAttack?.(m, s) ?? 'recover';
      setState(m, next, s);
    }
  },

  /** The punish window. Deliberately long, and visibly embarrassed. */
  recover(m, s) {
    m.telegraph = Math.max(0, m.telegraph - s.fdt * 5);
    S.stop(m);
    if (m.stateTime > m.def.recoverTime * 0.55) facePlayer(m, s, 0.5);
    if (m.stateTime >= m.def.recoverTime) {
      setState(m, s.playerDead ? 'gloat' : 'circle', s);
    }
  },

  stagger(m, s) {
    S.stop(m);
    if (m.stateTime >= m.staggerFor) {
      setState(m, s.playerDead ? 'gloat' : (distPlayer(m, s) < m.def.ring * 1.3 ? 'circle' : 'approach'), s);
    }
  },

  flee(m, s) {
    if (!s.playerPos) { setState(m, 'idle', s); return; }
    S.flee(m, s.playerPos.x, s.playerPos.z, m.def.speed * 1.25);
    // runs away looking over its shoulder
    m.faceYaw = Math.atan2(-m.desired.x, -m.desired.z);
    m.turnScale = 1.4;
    if (m.stateTime > 2.6 || distPlayer(m, s) > m.def.noticeRadius) {
      setState(m, 'approach', s);
    }
  },

  /** Player is down. Everyone celebrates, badly. */
  gloat(m, s) {
    S.stop(m);
    if (s.playerPos) facePlayer(m, s, 0.5);
  },

  die() { /* corpse physics is driven by AISystem */ },
};

// --- shared animation -------------------------------------------------------

/**
 * Eye tracking. The pupils are sprung rather than snapped, so they overshoot
 * and settle — that lag is the entire "googly" effect and it costs two springs.
 */
export function trackEyes(m, dt, s) {
  const p = m.parts;
  const a = m.anim;
  let ax = 0, ay = 0;
  if (!m.alive) {
    // dead eyes spin lazily in opposite directions — cheap, reliable comedy
    ax = Math.sin(m.deadTime * 11);
    ay = Math.cos(m.deadTime * 9);
  } else if (s.playerPos) {
    const dx = s.playerPos.x - m.pos.x, dz = s.playerPos.z - m.pos.z;
    const dy = (s.playerPos.y + 1.15) - (m.pos.y + m.def.eyeHeight);
    const len = Math.sqrt(dx * dx + dz * dz) || 1e-4;
    const cy = Math.cos(m.yaw), sy = Math.sin(m.yaw);
    // component along the monster's own right vector — no matrices needed
    ax = clamp((dx * cy - dz * sy) / len, -1, 1);
    ay = clamp(dy / Math.max(1.0, len), -0.9, 0.9);
  }
  // a stagger scrambles them completely
  if (m.state === 'stagger') {
    ax += Math.sin(m.stateTime * 34) * 0.8;
    ay += Math.cos(m.stateTime * 29) * 0.6;
  }

  const lx = a.eyeLX.step(ax, dt), ly = a.eyeLY.step(ay, dt);
  const rx = a.eyeRX.step(ax, dt), ry = a.eyeRY.step(ay, dt);
  const pop = a.eyePop.step(0, dt);

  a.blinkT -= dt;
  let lid = 0;
  if (a.blinkT < 0.12) {
    lid = Math.sin(clamp01((0.12 - a.blinkT) / 0.12) * Math.PI);
    if (a.blinkT <= 0) a.blinkT = s.rng.range(2.2, 6.5);
  }

  if (!p.eyeL) return;   // the baron has helmet pips instead, driven from lx
  const squint = m.state === 'telegraph' ? m.telegraph * 0.5 : 0;
  // Eyes bulge on impact and when a monster wins its turn to attack. The pop is
  // the loudest cheap signal a cartoon face has, so it is spent deliberately.
  const bulge = 1 + clamp(pop, -3, 12) * 0.045;

  if (p.eyeL.shared) {
    // Kinds whose eyes sit on one rigid skull share a merged ball mesh and a
    // merged pupil mesh — two draws for a whole face. They blink together (they
    // always did) and the two tracking springs are averaged so neither eye's
    // overshoot is thrown away.
    applyPupil(p.eyeL, (lx + rx * 0.94) * 0.5, (ly + ry) * 0.5);
    setLid(p.eyeL, lid * 2.3 + squint, bulge, lid);
    return;
  }
  applyPupil(p.eyeL, lx, ly);
  applyPupil(p.eyeR, rx * 0.94, ry);
  setLid(p.eyeL, a.lidBaseL + lid * 2.3 + squint, bulge, lid);
  setLid(p.eyeR, a.lidBaseR + lid * 2.3 + squint, bulge * 0.98, lid);
}

function applyPupil(eye, x, y) {
  const r = eye.r;
  eye.pupil.position.x = clamp(x, -1.05, 1.05) * r * 0.4;
  eye.pupil.position.y = clamp(y, -1.05, 1.05) * r * 0.36;
}

function setLid(eye, angle, scale, blink) {
  if (eye.lid) eye.lid.rotation.x = angle;
  // lidless eyes (the runt) blink by squashing, which reads identically at
  // gameplay distance and costs two fewer draw calls on the commonest kind
  eye.group.scale.set(scale, eye.lid ? scale : scale * (1 - blink * 0.85), scale);
}

/**
 * Everything that is true of all five kinds: squash/stretch, body lean, the
 * surprise mark, the telegraph rig, and the final root transform.
 */
export function animateCommon(m, dt, s) {
  const a = m.anim;
  const p = m.parts;

  trackEyes(m, dt, s);

  // Squash spring: negative = squashed flat, positive = stretched tall.
  // Hard-limited on the way out. Springs are the one place in this system where
  // a numerical excursion becomes a transform, and a monster stretched to the
  // horizon is a far worse bug than a squash that clips at 60%.
  const sq = clamp(a.squash.step(0, dt), -8, 8) * 0.055;
  const pv = p.pivot ?? m.root;
  const sy = clamp((1 + sq) * m.scaleY, 0.2, 2.4);
  const sxz = clamp(1 - sq * 0.55, 0.2, 2.4);
  pv.scale.set(clamp(sxz * m.scaleX, 0.2, 2.4), sy, clamp(sxz * m.scaleZ, 0.2, 2.4));

  // lean into acceleration — bodies that don't lean look like they're on rails
  const ax = clamp(a.leanX.step(m.leanTargetX, dt), -1.2, 1.2);
  const az = clamp(a.leanZ.step(m.leanTargetZ, dt), -1.2, 1.2);

  m.root.position.set(m.pos.x, m.pos.y + m.visualY, m.pos.z);
  m.root.rotation.set(ax + m.tiltX, m.yaw, az + m.tiltZ);
  m.root.scale.setScalar(clamp(m.sizeScale * m.deathScale, 0, 2));

  // "!" over the head during the double-take, with an overshoot pop
  if (m.bangT > 0 && m.alive) {
    m.bangT -= dt;
    const bang = p.bang;
    bang.visible = true;
    const age = 0.55 - m.bangT;
    const k = age < 0.18 ? easeOutBack(clamp01(age / 0.18), 3.2) : 1;
    const fade = clamp01(m.bangT / 0.18);
    bang.scale.setScalar(k * (0.9 + Math.sin(age * 26) * 0.06));
    // heightLocal, not height: the mark is parented under the root, which is
    // already scaled by the kind's size, so using the world height would push
    // the "!" up by the size factor twice.
    bang.position.set(0.12, m.heightLocal + 0.5 + k * 0.12, 0);
    bang.rotation.z = Math.sin(age * 18) * 0.14;
    bang.userData.mat.opacity = fade;
    bang.userData.outlineMat.opacity = fade * 0.92;
    // TRUE billboard. Cancelling only the monster's yaw left the mark facing
    // wherever the monster happened not to be looking, and edge-on a 12cm-thick
    // glyph is an untextured coloured slab hanging in mid-air — which is exactly
    // what it looked like in capture. Point its +Z at the camera instead.
    const cam = s.ctx?.camera;
    const face = cam
      ? Math.atan2(cam.position.x - m.pos.x, cam.position.z - m.pos.z)
      : m.yaw + Math.PI;
    bang.rotation.y = face - m.yaw;
    if (m.bangT <= 0) bang.visible = false;
  } else if (m.bangT > 0) {
    // died mid-pop: the mark goes with it rather than hanging over the corpse
    m.bangT = 0;
    p.bang.visible = false;
  }

  applyDetailLod(m);
  updateTelegraphRig(m, dt, s);
}

/**
 * Distance detail culling. `m.lod` is published by the perf subsystem (0 near,
 * 1 mid, 2 far, 3 culled); anything past 11 metres loses its teeth, studs
 * and pips, none of which cover a pixel at that range.
 * Guarded by a change check so the common case is one integer compare.
 */
function applyDetailLod(m) {
  const lod = m.lod ?? 0;
  const want = lod < 1;
  if (m._detailOn === want) return;
  m._detailOn = want;
  const list = m.parts.detail;
  if (!list) return;
  for (let i = 0; i < list.length; i++) list[i].visible = want;
}

const _anchor = new THREE.Vector3();

function updateTelegraphRig(m, dt, s) {
  const rig = m.tele;
  const tg = m.telegraph;
  const shell = m.parts.tell;
  if (tg <= 0.004) {
    if (rig.group.visible) rig.group.visible = false;
    if (shell?.mesh.visible) { shell.mesh.visible = false; shell.mat.opacity = 0; }
    return;
  }
  rig.group.visible = true;

  const e = easeInCubic(tg);
  const r = m.teleRadius;
  const fx = -Math.sin(m.yaw) * m.teleOffset;
  const fz = -Math.cos(m.yaw) * m.teleOffset;
  // the ring sits on the terrain, not on an imaginary y=0 plane
  rig.group.position.set(m.pos.x + fx, m.groundY ?? 0, m.pos.z + fz);

  // outer ring: the promise — this is how far the attack reaches, at full size
  // from the first frame so the player can judge distance immediately. It spins
  // faster as the release approaches, which reads as a countdown even in
  // peripheral vision.
  rig.ring.scale.setScalar(r);
  rig.ring.rotation.z -= dt * (0.9 + tg * 5.5);
  rig.ringMat.opacity = 0.3 + tg * 0.55;
  // inner disc: the clock — it fills the ring as the windup completes
  rig.fill.scale.setScalar(r * e);
  rig.fillMat.opacity = 0.1 + tg * 0.34;
  // chevrons: which way the blow is going, which a circle cannot say
  if (rig.chev) {
    rig.chev.scale.setScalar(r);
    rig.chev.rotation.z = m.yaw;
    rig.chevMat.opacity = (0.25 + tg * 0.6) * (0.7 + Math.sin(s.time * 12 - tg * 6) * 0.3);
  }

  // charge orb rides the business end of the weapon
  const anchor = m.parts.teleAnchor;
  if (anchor) {
    anchor.getWorldPosition(_anchor);
    rig.orb.position.copy(_anchor).sub(rig.group.position);
    const pulse = 1 + Math.sin(s.time * 34) * 0.12 * tg;
    rig.orb.scale.setScalar((0.3 + e * 1.5) * pulse);
    rig.orbMat.opacity = 0.25 + tg * 0.75;
  }

  // colour ramps warm -> white-hot as the release approaches
  const hot = easeInQuart(tg);
  rig.ringMat.color.setRGB(1, 0.45 + hot * 0.5, 0.15 + hot * 0.75);
  rig.fillMat.color.copy(rig.ringMat.color);
  rig.orbMat.color.copy(rig.ringMat.color);
  if (rig.chevMat) rig.chevMat.color.copy(rig.ringMat.color);

  if (shell) {
    shell.mesh.visible = true;
    shell.mat.opacity = tg * tg * 0.55 * (0.75 + Math.sin(s.time * 40) * 0.25);
  }
}

/** Simple two-bone leg swing used by several kinds. */
function legSwing(hip, knee, phase, amp, kneeAmp, lift) {
  const sw = Math.sin(phase);
  const co = Math.cos(phase);
  hip.rotation.x = sw * amp;
  if (knee) knee.rotation.x = -Math.max(0, co) * kneeAmp - lift;
}

// --- kind brains ------------------------------------------------------------

export const BRAINS = {};

/* ========================================================================== *
 *  GLOOP — inflates when angry, deflates when hit, belly-flops when committed
 * ========================================================================== */
BRAINS[KIND.BLOB] = {
  init(m) {
    m.anim.inflate = new Spring1(0, 130, 12);
    m.anim.jiggleX = new Spring1(0, 95, 6.5);   // low damping: proper jelly
    m.anim.jiggleZ = new Spring1(0, 95, 6.5);
    m.anim.antenna = new Spring1(0, 70, 5.0);
    m.anim.prevPhase = 0;
    m.teleOffset = 1.5;
    m.teleRadius = 1.9;
  },

  enter(m, s, name) {
    if (name === 'attack') { m.lungeX = -Math.sin(m.yaw); m.lungeZ = -Math.cos(m.yaw); m.flopped = false; }
    if (name === 'stagger') {
      // the deflate: all that hot air leaves at once
      m.anim.inflate.set(-0.34);
      m.anim.inflate.impulse(-4);
      s?.sys.sfx('mon_deflate', m.pos, m.pitch * 1.25, 0.85);
    }
  },

  /** Swells like a balloon, wobbling harder the fuller it gets. */
  telegraph(m, s, p) {
    m.anim.inflate.step(p * 0.55, s.fdt);
    if (p > 0.55) {
      m.anim.jiggleX.impulse(Math.sin(s.time * 47) * 26 * s.fdt);
      m.anim.jiggleZ.impulse(Math.cos(s.time * 41) * 24 * s.fdt);
    }
    if (p > 0.5 && !m.chargedSfx) {
      m.chargedSfx = true;
      s.sys.sfx('mon_inflate', m.pos, m.pitch * 0.9, 0.7);
    }
    if (p < 0.5) m.chargedSfx = false;
  },

  /** Launches itself. No steering mid-air — commit is the joke and the fairness. */
  attack(m, s, t) {
    m.driven = true;
    if (t < 0.1) {
      // crouch before the leap
      m.vel.x *= 0.6; m.vel.z *= 0.6;
      m.anim.inflate.step(0.62, s.fdt);
    } else if (!m.flopped) {
      m.flopped = true;
      m.vy = 5.4;
      m.airborne = true;
      m.vel.x = m.lungeX * 8.2;
      m.vel.z = m.lungeZ * 8.2;
      m.anim.squash.impulse(14);
      s.sys.sfx('mon_leap', m.pos, m.pitch, 0.8);
    } else {
      if (!m.hitDone && s.sys.hitPlayerCone(m, 1.7, Math.PI, m.def.damage, m.def.knockback)) {
        m.hitDone = true;
      }
      if (!m.airborne) {
        // splat
        m.anim.squash.impulse(-30);
        m.anim.inflate.set(-0.22);
        m.vel.x *= 0.18; m.vel.z *= 0.18;
        s.sys.impactGround(m, 1.4, '#b8ff6a');
        s.sys.shake(m, 0.16, 0.24, 26);
        s.sys.sfx('mon_splat', m.pos, m.pitch * 0.85, 0.9);
        setState(m, 'recover', s);
      }
    }
  },

  animate(m, dt, s) {
    const p = m.parts, a = m.anim;
    const speed = Math.sqrt(m.vel.x * m.vel.x + m.vel.z * m.vel.z);

    // hop gait — a blob has no legs, so its locomotion IS the bouncing
    if (!m.airborne && m.alive && speed > 0.25) {
      a.gait += dt * (3.4 + speed * 1.4);
      const ph = Math.sin(a.gait);
      m.visualY = Math.abs(ph) * 0.13 * clamp01(speed / 1.6);
      if (ph < 0 && a.prevPhase >= 0) {
        a.squash.impulse(-7 * clamp01(speed / 2));
        s.sys.foot(m, 0.28, m.pitch * 1.1);
      }
      a.prevPhase = ph;
    } else if (!m.airborne) {
      m.visualY = damp(m.visualY, 0, 12, dt);
    }

    const inf = a.inflate.step(m.state === 'telegraph' ? m.telegraph * 0.55 : 0, dt);
    // health drives base size: a nearly-dead Gloop is visibly a sad little bag
    const hp = clamp01(m.health / m.maxHealth);
    const base = lerp(0.72, 1.0, hp * hp);
    const jx = a.jiggleX.step(0, dt) * 0.01;
    const jz = a.jiggleZ.step(0, dt) * 0.01;
    m.scaleX = base * (1 + inf * 0.9 + jx);
    m.scaleY = base * (1 + inf * 0.55 - jx * 0.7 - jz * 0.7);
    m.scaleZ = base * (1 + inf * 0.9 + jz);

    // mouth: a grin normally, a horrified O during the windup, wide on impact
    const open = m.state === 'telegraph' ? m.telegraph * 1.6
      : m.state === 'attack' ? 2.2
        : m.state === 'stagger' ? 1.8 : 0.15 + Math.sin(s.time * 1.7) * 0.08;
    // tongue and fangs are baked into the mouth and body buffers now, so the
    // jaw opening is one scale on one mesh. Base scale follows the three-lobe
    // grin geometry, which is already mouth-width — it no longer needs a 2x
    // stretch to span the face.
    p.mouth.scale.set(1.05 - open * 0.14, 0.5 + open * 0.85, 0.72 + open * 0.26);

    // Eye stalks. The long one lags the short one because it is heavier, which
    // is the whole reason they were made different lengths. Follow-through is
    // driven off the body's vertical motion so every hop whips them.
    const alarm = m.state === 'notice' ? 1 : m.telegraph;
    a.antenna.impulse((m.visualY - a.prevY) * 55);
    a.prevY = m.visualY;
    const lag = a.antenna.step(0, dt);
    const sway = wobble(s.time * 2.2 + m.phase) * 0.16 + m.vel.x * 0.03;
    p.stalkL.rotation.z = -0.2 - sway - alarm * 0.22;
    p.stalkR.rotation.z = 0.42 + sway * 0.7 + alarm * 0.3;
    p.stalkL.rotation.x = clamp(-m.vel.z * 0.06 - lag * 0.1, -1.0, 1.0) + wobble(s.time * 1.9) * 0.12;
    p.stalkR.rotation.x = clamp(-m.vel.z * 0.05 - lag * 0.07, -1.0, 1.0) - wobble(s.time * 2.4) * 0.1;

    // feet paddle uselessly while airborne
    const air = m.airborne ? 1 : 0;
    p.feet.rotation.x = Math.sin(s.time * 14) * 0.45 * air;
    p.feet.position.y = 0.11 + air * 0.03;

    m.leanTargetX = clamp(m.vel.z * 0.035, -0.2, 0.2) * Math.cos(m.yaw) + clamp(m.vel.x * 0.035, -0.2, 0.2) * -Math.sin(m.yaw);
    m.leanTargetZ = clamp(-m.vel.x * 0.03, -0.2, 0.2) * Math.cos(m.yaw);
  },

  /** Dies like a balloon let go of: zips around the arena, then flat. */
  death(m, dt, s) {
    const t = m.deadTime;
    if (t < 0.9 && !m.deathGrounded) {
      const a = t * 26 + m.phase;
      m.vel.x = Math.cos(a) * 7 * (1 - t);
      m.vel.z = Math.sin(a) * 7 * (1 - t);
      m.tiltZ += dt * 14;
      m.scaleY = lerp(1, 0.35, clamp01(t / 0.9));
      m.scaleX = m.scaleZ = lerp(1, 1.25, clamp01(t / 0.9));
      if (!m.raspberry) { m.raspberry = true; s.sys.sfx('mon_raspberry', m.pos, m.pitch * 1.3, 1.0); }
    }
  },
};

/* ========================================================================== *
 *  LANKIN — all legs, no coordination. Trips over itself on a regular basis.
 * ========================================================================== */
BRAINS[KIND.STILT] = {
  init(m) {
    m.anim.neckSpring = new Spring1(0, 55, 5.2);
    m.anim.neckSide = new Spring1(0, 55, 5.2);
    m.anim.hipY = new Spring1(0, 120, 14);
    m.tripT = 0;
    m.teleOffset = 1.7;
    m.teleRadius = 1.5;
  },

  enter(m, s, name) {
    if (name === 'trip') {
      s?.sys.sfx('mon_trip', m.pos, m.pitch, 0.85);
      m.anim.neckSpring.impulse(-14);
      m.tripDir = m.yaw;
      m.vel.x *= 0.25; m.vel.z *= 0.25;
    }
    if (name === 'attack') { m.pecked = false; }
  },

  /** Rears back, neck coiled into an S, beak pointed at the sky. */
  telegraph(m, s, p) {
    m.anim.hipY.step(0.22 * p, s.fdt);
    m.anim.neckSpring.step(-1.5 * p, s.fdt);
    if (p > 0.75) m.anim.neckSide.impulse(Math.sin(s.time * 52) * 20 * s.fdt);
  },

  /** A single fast downward stab. Fast because the windup was so slow. */
  attack(m, s, t) {
    if (t < 0.16) {
      m.anim.neckSpring.step(-1.8, s.fdt);
      S.stop(m);
    } else {
      m.anim.neckSpring.step(2.4, s.fdt);
      // lunges forward on the strike so it can actually reach
      m.driven = true;
      m.vel.x = damp(m.vel.x, -Math.sin(m.yaw) * 4.5, 8, s.fdt);
      m.vel.z = damp(m.vel.z, -Math.cos(m.yaw) * 4.5, 8, s.fdt);
      if (!m.hitDone && t > 0.2) {
        m.hitDone = true;
        if (!s.sys.hitPlayerCone(m, 2.3, 0.8, m.def.damage, m.def.knockback)) {
          m.stuckBeak = true;   // whiffed: beak goes into the dirt
          s.sys.impactGround(m, 0.6, '#ffd05a');
        }
      }
    }
  },

  afterAttack(m) { return 'recover'; },

  states: {
    /**
     * Legs tangle, whole thing folds up and lands in a heap, then unfolds like
     * a deckchair. A completely free punish window that the player earns just
     * by making it turn hard.
     */
    trip(m, s) {
      S.stop(m);
      const t = m.stateTime;
      if (t > 1.85) {
        m.anim.hipY.impulse(6);
        setState(m, s.playerPos && !s.playerDead ? 'approach' : 'idle', s);
      }
    },
  },

  /** Turning sharply at speed is what trips it — the cause is visible. */
  postThink(m, s) {
    if (m.state !== 'approach' && m.state !== 'circle') return;
    const speed = Math.sqrt(m.vel.x * m.vel.x + m.vel.z * m.vel.z);
    const turning = Math.abs(m.turnRateActual);
    m.tripT -= s.fdt;
    if (m.tripT <= 0 && speed > m.def.speed * 0.38) {
      const risk = m.def.tripChance * s.fdt * (0.35 + turning * 1.2);
      if (s.rng.chance(risk)) {
        m.tripT = s.rng.range(5, 11);
        setState(m, 'trip', s);
      }
    }
  },

  animate(m, dt, s) {
    const p = m.parts, a = m.anim;
    const speed = Math.sqrt(m.vel.x * m.vel.x + m.vel.z * m.vel.z);
    const tripping = m.state === 'trip';
    const t = m.stateTime;

    if (tripping) {
      // fold: 0-0.25 the collapse, 0.25-1.5 lying there, 1.5-1.85 the unfold
      const fall = clamp01(t / 0.25);
      const rise = clamp01((t - 1.5) / 0.35);
      const down = fall - rise * fall;
      m.tiltX = lerp(0, 1.32, easeInCubic(down));
      m.visualY = -lerp(0, 0.15, down);
      const splay = lerp(0, 1.5, down);
      p.legL.hip.rotation.x = -splay; p.legL.hip.rotation.z = -splay * 0.5;
      p.legR.hip.rotation.x = splay * 0.7; p.legR.hip.rotation.z = splay * 0.55;
      p.legL.knee.rotation.x = splay * 1.6;
      p.legR.knee.rotation.x = splay * 1.9;
      p.hips.position.y = 2.5 - down * 1.8;
      // legs cycle uselessly in the air like an upended beetle
      if (down > 0.6) {
        p.legL.knee.rotation.x += Math.sin(s.time * 12) * 0.4;
        p.legR.knee.rotation.x += Math.cos(s.time * 13) * 0.4;
      }
    } else {
      m.tiltX = damp(m.tiltX, 0, 9, dt);
      const stride = 2.0 + speed * 0.9;
      a.gait += dt * stride;
      const amp = clamp01(speed / m.def.speed) * 0.85;
      legSwing(p.legL.hip, p.legL.knee, a.gait, amp, 1.1 * amp, 0.12);
      legSwing(p.legR.hip, p.legR.knee, a.gait + Math.PI, amp, 1.1 * amp, 0.12);
      p.legL.ankle.rotation.x = -p.legL.hip.rotation.x * 0.6 - p.legL.knee.rotation.x * 0.5;
      p.legR.ankle.rotation.x = -p.legR.hip.rotation.x * 0.6 - p.legR.knee.rotation.x * 0.5;
      // body bobs twice per stride, and the whole thing sways side to side
      const bob = Math.abs(Math.cos(a.gait)) * 0.1 * amp;
      p.hips.position.y = 2.5 - bob
        + clamp(a.hipY.step(m.state === 'telegraph' ? 0.22 * m.telegraph : 0, dt), -0.8, 0.6);
      p.hips.rotation.z = Math.sin(a.gait) * 0.12 * amp;
      m.visualY = 0;
    }

    // neck: driven by a spring so it whips on the peck and droops at rest
    const coil = a.neckSpring.step(tripping ? -0.4 : (m.state === 'idle' || m.state === 'wander' ? 0.35 : 0), dt);
    const side = a.neckSide.step(0, dt);
    // Two joints carrying two beads each. Per-joint amplitude is scaled by the
    // segment count so the total droop is identical to the old four-bead chain —
    // fewer draw calls, same S-curve.
    const kNeck = 2 / p.neck.length;
    for (let i = 0; i < p.neck.length; i++) {
      const w = (i + 1) / p.neck.length;
      p.neck[i].rotation.x = clamp((coil * 0.32 * w + 0.2 * w) * kNeck, -1.1, 1.1);
      p.neck[i].rotation.z = (side * 0.1 * w) * kNeck + Math.sin(s.time * 1.7 + i * 0.5 + m.phase) * 0.05;
    }
    p.head.rotation.x = clamp(-coil * 0.22 - 0.12, -1.2, 1.2);
    // the skull carries the hair tuft, so a touch of counter-rotation reads as
    // the hair lagging the head
    p.tuft.rotation.z = clamp(side * 0.03, -0.3, 0.3) + Math.sin(s.time * 2.6 + m.phase) * 0.04;

    // Noodle arms flail with the body; they never do anything useful. The whole
    // limb is one mesh now, so the flail is two axes at the shoulder instead of
    // one at the shoulder and one at an elbow — same read, half the draws.
    const flail = tripping ? 3.5 : (0.4 + speed * 0.35);
    p.armL.sh.rotation.x = (Math.sin(s.time * 3.4 + m.phase) * 0.3
      + Math.sin(s.time * 4.2 + m.phase) * 0.34) * flail;
    p.armR.sh.rotation.x = (Math.cos(s.time * 3.1 + m.phase) * 0.28
      + Math.cos(s.time * 4.6 + m.phase) * 0.36) * flail;
    p.armL.sh.rotation.z = 0.25 + Math.sin(s.time * 2.2) * 0.15 + Math.sin(s.time * 5.1) * 0.1 * flail;
    p.armR.sh.rotation.z = -0.25 - Math.cos(s.time * 2.4) * 0.15 - Math.cos(s.time * 4.7) * 0.1 * flail;

    m.leanTargetX = tripping ? 0 : clamp(speed * 0.05, 0, 0.18);
    m.leanTargetZ = 0;
  },

  death(m, dt, s) {
    // folds up like a deckchair, legs last
    const t = clamp01(m.deadTime / 0.6);
    const p = m.parts;
    p.legL.hip.rotation.x = lerp(p.legL.hip.rotation.x, -2.2, t * 0.2);
    p.legR.hip.rotation.x = lerp(p.legR.hip.rotation.x, -2.0, t * 0.2);
    p.legL.knee.rotation.x = lerp(p.legL.knee.rotation.x, 2.6, t * 0.2);
    p.legR.knee.rotation.x = lerp(p.legR.knee.rotation.x, 2.7, t * 0.2);
  },
};

/* ========================================================================== *
 *  GNASH — charges, misses, skids, is furious about it
 * ========================================================================== */
BRAINS[KIND.RUNT] = {
  init(m) {
    m.anim.jaw = new Spring1(0, 200, 13);
    m.anim.brow = new Spring1(0, 160, 12);
    // very low damping: ears are supposed to keep going after the head stops
    m.anim.earL = new Spring1(0, 62, 3.6);
    m.anim.earR = new Spring1(0, 74, 4.0);
    m.teleOffset = 2.4;
    m.teleRadius = 1.4;
  },

  enter(m, s, name) {
    if (name === 'attack') {
      // Direction locks the instant the charge starts. It will not steer. This
      // is the entire character: 100% commitment, 0% judgement.
      m.chargeX = -Math.sin(m.yaw);
      m.chargeZ = -Math.cos(m.yaw);
      m.anim.jaw.impulse(30);
      s?.sys.sfx('mon_charge_yell', m.pos, m.pitch * 1.2, 0.9);
    }
    if (name === 'skid') {
      s?.sys.sfx('mon_skid', m.pos, m.pitch * 1.1, 0.7);
      m.anim.brow.impulse(-20);
    }
  },

  telegraph(m, s, p) {
    // leans back, legs already spinning — cartoon wind-up
    m.leanTargetX = -0.5 * p;
    m.anim.jaw.step(p * 0.6, s.fdt);
    if (p > 0.6) s.sys.dust(m, 0.35, s.fdt);
  },

  attack(m, s, t) {
    m.driven = true;
    const sp = m.def.chargeSpeed * (t < 0.08 ? t / 0.08 : 1);
    m.vel.x = m.chargeX * sp;
    m.vel.z = m.chargeZ * sp;
    if (!m.hitDone && s.sys.hitPlayerCone(m, 1.25, Math.PI * 0.8, m.def.damage, m.def.knockback)) {
      m.hitDone = true;
      s.sys.shake(m, 0.12, 0.18, 30);
    }
    s.sys.dust(m, 0.6, s.fdt);
  },

  afterAttack() { return 'skid'; },

  states: {
    /**
     * The overshoot. It cannot stop, so it drags to a halt with its heels down,
     * then has to work out where the player went. Half a second of pure gift.
     */
    skid(m, s) {
      m.driven = true;
      const t = m.stateTime;
      const k = Math.exp(-6.5 * t);
      m.vel.x *= 0.86; m.vel.z *= 0.86;
      s.sys.dust(m, 0.5 * k, s.fdt);
      if (t > 0.34 && s.playerPos) facePlayer(m, s, 2.2);
      if (t > m.def.recoverTime) {
        m.attackCd = m.def.cooldown;
        setState(m, s.playerDead ? 'gloat' : 'circle', s);
      }
    },
  },

  animate(m, dt, s) {
    const p = m.parts, a = m.anim;
    const speed = Math.sqrt(m.vel.x * m.vel.x + m.vel.z * m.vel.z);
    const charging = m.state === 'attack';
    const skidding = m.state === 'skid';

    // legs: proper cartoon blur when charging
    a.gait += dt * (6 + speed * (charging ? 5.5 : 3.2));
    const amp = charging ? 1.5 : clamp01(speed / m.def.speed) * 0.9;
    p.legL.hip.rotation.x = Math.sin(a.gait) * amp;
    p.legR.hip.rotation.x = Math.sin(a.gait + Math.PI) * amp;
    if (skidding) {
      // heels dug in, both legs forward
      p.legL.hip.rotation.x = lerp(p.legL.hip.rotation.x, -1.0, 0.4);
      p.legR.hip.rotation.x = lerp(p.legR.hip.rotation.x, -0.85, 0.4);
    }

    // body bounces with each step, and vibrates constantly with pure rage
    const rage = m.state === 'telegraph' ? 1.6 : (m.state === 'idle' ? 0.3 : 0.7);
    m.visualY = Math.abs(Math.sin(a.gait)) * 0.05 * clamp01(speed / 2)
      + noise1(s.time * 61 + m.phase) * 0.012 * rage;
    p.head.rotation.z = noise1(s.time * 53 + m.phase * 2) * 0.05 * rage;

    const jaw = a.jaw.step(charging ? 1.0 : (m.state === 'telegraph' ? 0.5 : 0.08), dt);
    p.jaw.rotation.x = clamp(jaw * 0.55, 0, 0.95);
    p.jaw.position.y = -0.12 - clamp(jaw, 0, 1) * 0.03;

    // the unibrow does most of the acting
    const browTarget = skidding ? -0.15 : (m.state === 'stagger' ? -0.5 : 0.35 + m.telegraph * 0.35);
    const brow = a.brow.step(browTarget, dt);
    p.brow.rotation.x = -0.35 - brow * 0.5;
    p.brow.position.y = 0.3 - brow * 0.045;

    p.tail.rotation.y = Math.sin(s.time * 22 + m.phase) * 0.5 * (0.3 + rage);
    p.tail.rotation.x = Math.sin(s.time * 17 + m.phase * 1.7) * 0.22;

    // The ears. They are the silhouette and they do most of the acting: they
    // stream backwards during a charge, prick straight up on the windup, and
    // flop with every footfall the rest of the time.
    const earPin = charging ? 1.35 : (m.state === 'telegraph' ? -0.55 : 0);
    a.earL.impulse((Math.sin(a.gait) - a.prevPhase) * 2.4 * amp);
    a.prevPhase = Math.sin(a.gait);
    const el = a.earL.step(earPin, dt);
    const er = a.earR.step(earPin * 0.85, dt);
    // Rest angle matters more than the motion, and these constants are the rest
    // pose — the factory's pivot rotation is overwritten here every frame, so
    // this is the only place the number lives. A positive X rest rakes the ears
    // up and back over the skull (an alert animal); the near-zero X they used to
    // sit at, combined with a wide splay, is what read as a manta ray.
    p.earL.rotation.x = clamp(el * 0.75 + 0.20, -1.4, 1.6);
    p.earR.rotation.x = clamp(er * 0.7 + 0.26, -1.4, 1.6);
    p.earL.rotation.z = 0.46 - clamp(el, -1, 1.2) * 0.34 + Math.sin(s.time * 6.3 + m.phase) * 0.09;
    p.earR.rotation.z = -0.58 + clamp(er, -1, 1.2) * 0.32 - Math.sin(s.time * 5.7 + m.phase) * 0.08;

    m.leanTargetX = charging ? 0.42 : (skidding ? -0.55 * Math.exp(-4 * m.stateTime) : clamp(speed * 0.05, 0, 0.25));
    m.leanTargetZ = clamp(-m.turnRateActual * 0.35, -0.35, 0.35);
    m.scaleX = m.scaleZ = 1 + (charging ? 0.06 : 0);
    m.scaleY = 1 - (charging ? 0.06 : 0);
  },

  death(m, dt, s) {
    // spins like a dropped top, still furious
    m.tiltZ += dt * 22 * (1 - clamp01(m.deadTime / 1.5));
  },
};

/* ========================================================================== *
 *  SIR CLANGWORTH — telegraphs for a year, hits like a truck, gets stuck
 * ========================================================================== */
BRAINS[KIND.BARON] = {
  // He does not flop onto his side like a body — he goes over backwards in one
  // piece, which is what `death` below authors. See AISystem.#corpse.
  flop: false,

  init(m) {
    m.anim.hammer = new Spring1(0, 90, 11);
    m.anim.pauldron = new Spring1(0, 110, 9);
    m.anim.cape = new Spring1(0, 60, 6);
    m.teleOffset = 1.5;
    m.teleRadius = 3.1;
    m.poise = true;
  },

  enter(m, s, name) {
    if (name === 'telegraph') { m.clanked = false; m.slammed = false; }
    if (name === 'stuck') s?.sys.sfx('mon_grunt', m.pos, m.pitch * 0.8, 0.7);
  },

  /**
   * The longest windup in the game: hammer goes up over a full second, holds,
   * trembles, and the ground ring shows exactly how big the blast is. If this
   * one hits you, you had a second and a third of a second to move.
   */
  telegraph(m, s, p) {
    const raise = smoothstep(clamp01(p / 0.62));
    m.anim.hammer.step(-2.35 * raise, s.fdt);
    m.anim.pauldron.step(raise * 0.5, s.fdt);
    if (p > 0.62) {
      const tremble = (p - 0.62) / 0.38;
      m.anim.hammer.impulse(Math.sin(s.time * 61) * 30 * tremble * s.fdt);
      m.tiltZ = Math.sin(s.time * 44) * 0.02 * tremble;
    }
    if (!m.clanked && p > 0.6) {
      m.clanked = true;
      s.sys.sfx('mon_clank', m.pos, m.pitch, 0.8);
    }
  },

  attack(m, s, t) {
    m.driven = true;
    m.vel.x *= 0.8; m.vel.z *= 0.8;
    if (t < 0.14) {
      m.anim.hammer.step(-2.6, s.fdt);   // tiny extra lift before the drop
    } else if (!m.slammed) {
      m.slammed = true;
      m.anim.hammer.set(0.65);
      m.anim.hammer.impulse(30);
      m.anim.squash.impulse(-16);
      m.anim.cape.impulse(-22);
      const hit = s.sys.hitPlayerAt(m,
        m.pos.x - Math.sin(m.yaw) * 1.5, m.pos.z - Math.cos(m.yaw) * 1.5,
        m.def.slamRadius, m.def.damage, m.def.knockback);
      m.landedIt = hit;
      s.sys.impactGround(m, 2.4, '#ffb03c', 1.5);
      s.sys.shake(m, hit ? 0.55 : 0.4, 0.42, 22);
      s.sys.sfx('mon_slam', m.pos, m.pitch * 0.8, 1.0);
    }
  },

  /** Whiffing buries the hammer, and he has to pull it out. In front of everyone. */
  afterAttack(m) { return m.landedIt ? 'recover' : 'stuck'; },

  states: {
    stuck(m, s) {
      S.stop(m);
      const t = m.stateTime;
      // three increasingly undignified tugs
      const tug = Math.sin(t * 9.5);
      m.anim.hammer.step(0.55 + tug * 0.22, s.fdt);
      m.leanTargetX = -0.22 + tug * 0.16;
      if (t > 1.45) {
        m.anim.hammer.impulse(-26);
        m.anim.squash.impulse(9);
        s.sys.sfx('mon_pop', m.pos, m.pitch, 0.75);
        m.attackCd = m.def.cooldown;
        setState(m, s.playerDead ? 'gloat' : 'circle', s);
      }
    },
  },

  animate(m, dt, s) {
    const p = m.parts, a = m.anim;
    const speed = Math.sqrt(m.vel.x * m.vel.x + m.vel.z * m.vel.z);

    // heavy, slow stomps; the whole body drops on each footfall
    a.gait += dt * (1.6 + speed * 1.5);
    const amp = clamp01(speed / m.def.speed) * 0.55;
    p.legL.hip.rotation.x = Math.sin(a.gait) * amp;
    p.legR.hip.rotation.x = Math.sin(a.gait + Math.PI) * amp;
    const foot = Math.abs(Math.cos(a.gait));
    m.visualY = -foot * 0.05 * amp;
    if (amp > 0.15) {
      const ph = Math.sin(a.gait);
      if (ph < 0 && a.prevPhase >= 0) {
        a.squash.impulse(-4);
        a.pauldron.impulse(6);
        s.sys.foot(m, 0.5, m.pitch * 0.7);
      }
      a.prevPhase = ph;
    }

    const ham = a.hammer.step(m.state === 'telegraph' || m.state === 'attack' || m.state === 'stuck'
      ? a.hammer.value : 0.2, dt);
    p.armR.root.rotation.x = clamp(ham, -2.9, 1.0);
    p.armR.elbow.rotation.x = clamp(-ham * 0.35, -1.2, 0.6);
    p.armR.hammer.rotation.x = clamp(ham * 0.25, -0.9, 0.6);
    // the hammer head buries itself in the ground when stuck
    p.armR.head.position.y = m.state === 'stuck' ? -0.52 : -0.62;

    const pl = a.pauldron.step(m.telegraph * 0.35, dt);
    p.pauldronL.rotation.z = 0.22 + pl * 0.3 + Math.sin(a.gait) * 0.05;
    p.pauldronR.rotation.z = -0.22 - pl * 0.26 - Math.sin(a.gait) * 0.05;
    p.pauldronL.position.y = 0.72 + pl * 0.05;

    // tiny arm gestures constantly — it has nothing else to do
    p.armL.root.rotation.x = Math.sin(s.time * 2.4 + m.phase) * 0.35 - m.telegraph * 0.9;
    p.armL.root.rotation.z = -0.4 - m.telegraph * 0.5;
    p.armL.elbow.rotation.x = -0.6 + Math.sin(s.time * 3.1) * 0.3;

    // cape lags behind everything
    const cape = a.cape.step(clamp(-speed * 0.09, -0.5, 0), dt);
    p.cape0.rotation.x = clamp(cape * 0.6 + 0.06, -0.9, 0.5);
    p.cape1.rotation.x = clamp(cape * 0.5 + Math.sin(s.time * 2.2) * 0.05, -0.9, 0.5);
    p.cape0.rotation.z = Math.sin(s.time * 1.6 + m.phase) * 0.06;

    p.crest.rotation.x = clamp(-cape * 0.25 + Math.sin(s.time * 3.4) * 0.06, -0.6, 0.6);

    // helmet pips slide toward the player instead of eyeballs
    const pips = p.pips;
    pips.mesh.position.x = pips.base + m.anim.eyeLX.value * 0.022;
    pips.mesh.position.y = 0.01 + m.anim.eyeLY.value * 0.012;
    pips.mat.opacity = 0.7 + m.telegraph * 0.3 + Math.sin(s.time * 2) * 0.08;

    // leans into the slam, otherwise just a touch of forward weight
    m.leanTargetX = m.state === 'attack' ? 0.3 : clamp(speed * 0.04, 0, 0.12);
    m.leanTargetZ = 0;
  },

  death(m, dt, s) {
    // topples like a statue rather than tumbling like a body
    const t = clamp01(m.deadTime / 0.85);
    m.tiltX = lerp(m.tiltX, 1.5, t * 0.12);
    if (!m.clang && m.deadTime > 0.55) {
      m.clang = true;
      s.sys.sfx('mon_armour_fall', m.pos, m.pitch * 0.7, 1.0);
      s.sys.shake(m, 0.3, 0.3, 18);
    }
  },
};

/* ========================================================================== *
 *  THREE LADS IN A CLOAK — a stack pretending to be a monster
 * ========================================================================== */
BRAINS[KIND.TOTEM] = {
  init(m) {
    m.anim.sway = new Spring1(0, 42, 3.6);     // very floaty: it's a tower
    m.anim.swayZ = new Spring1(0, 42, 3.6);
    m.anim.sep = new Spring1(0, 150, 9);       // segments popping apart
    m.teleOffset = 1.9;
    m.teleRadius = 2.1;
  },

  enter(m, s, name) {
    if (name === 'stagger') { m.anim.sep.impulse(16); s?.sys.sfx('mon_clatter', m.pos, m.pitch, 0.8); }
    if (name === 'attack') m.toppled = false;
    if (name === 'restack') s?.sys.sfx('mon_clatter', m.pos, m.pitch * 0.9, 0.6);
  },

  /** The top lad leans out over the player like a falling tree deciding where. */
  telegraph(m, s, p) {
    m.anim.sway.step(-0.9 * p, s.fdt);
    if (p > 0.6) m.anim.swayZ.impulse(Math.sin(s.time * 24) * 12 * s.fdt);
  },

  /** Topples forward as one piece. Reach is long, recovery is enormous. */
  attack(m, s, t) {
    m.driven = true;
    m.vel.x *= 0.86; m.vel.z *= 0.86;
    const fall = clamp01(t / 0.34);
    m.tiltX = easeInCubic(fall) * 1.45;
    if (!m.hitDone && t > 0.2) {
      m.hitDone = true;
      const hit = s.sys.hitPlayerAt(m,
        m.pos.x - Math.sin(m.yaw) * 1.9, m.pos.z - Math.cos(m.yaw) * 1.9,
        1.5, m.def.damage, m.def.knockback);
      s.sys.impactGround(m, 1.6, '#8fd8ff', 1.2);
      s.sys.shake(m, hit ? 0.34 : 0.22, 0.3, 20);
      s.sys.sfx('mon_thud', m.pos, m.pitch * 0.85, 0.9);
      m.anim.sep.impulse(20);
    }
  },

  afterAttack() { return 'restack'; },

  states: {
    /** Getting three lads back on each other's shoulders takes a while. */
    restack(m, s) {
      S.stop(m);
      const t = m.stateTime;
      const p = clamp01(t / m.def.recoverTime);
      m.tiltX = lerp(1.45, 0, easeOutCubic(clamp01(p * 1.25)));
      if (p > 0.55) facePlayer(m, s, 0.4);
      if (t >= m.def.recoverTime) {
        m.attackCd = m.def.cooldown;
        m.anim.sep.impulse(-8);
        setState(m, s.playerDead ? 'gloat' : 'circle', s);
      }
    },
  },

  animate(m, dt, s) {
    const p = m.parts, a = m.anim;
    const speed = Math.sqrt(m.vel.x * m.vel.x + m.vel.z * m.vel.z);

    /*
     * Shuffle: the bottom lad takes tiny steps and the tower sways twice as far.
     *
     * The base offsets here are load-bearing, not decoration. They used to be
     * z = -0.02 / +0.03, which quietly overwrote the forward placement the
     * factory gave the boots and parked them back under the middle of the
     * cloak — where nothing above ankle height can see them. The boots ARE the
     * gag for this kind, so the walk cycle now oscillates around where the
     * factory actually put them.
     */
    a.gait += dt * (3.2 + speed * 2.2);
    const amp = clamp01(speed / m.def.speed);
    p.footL.position.z = -0.40 + Math.sin(a.gait) * 0.18 * amp;
    p.footR.position.z = -0.34 + Math.sin(a.gait + Math.PI) * 0.18 * amp;
    p.footL.position.y = 0.115 + Math.max(0, Math.sin(a.gait)) * 0.07 * amp;
    p.footR.position.y = 0.115 + Math.max(0, Math.sin(a.gait + Math.PI)) * 0.07 * amp;
    m.visualY = Math.abs(Math.sin(a.gait * 2)) * 0.03 * amp;

    // Inverted-pendulum sway: each segment lags the one below it, so a nudge at
    // the bottom becomes a lurch at the top. This is the whole silhouette gag.
    a.sway.impulse(-(m.vel.x * Math.cos(m.yaw) - m.vel.z * Math.sin(m.yaw)) * 0.6 * dt);
    const sway = a.sway.step(m.state === 'telegraph' ? -0.9 * m.telegraph : 0, dt);
    const swayZ = a.swayZ.step(0, dt);
    p.seg1.rotation.x = sway * 0.45 + Math.sin(s.time * 1.3 + m.phase) * 0.03;
    p.seg1.rotation.z = swayZ * 0.4 + Math.sin(s.time * 1.7 + m.phase) * 0.04;
    p.seg2.rotation.x = sway * 0.75 + Math.sin(s.time * 1.9 + m.phase) * 0.05;
    p.seg2.rotation.z = swayZ * 0.7 - Math.sin(s.time * 2.3 + m.phase) * 0.05;
    p.head.rotation.x = -sway * 0.5;

    // the stack coming apart on impact
    const sep = a.sep.step(0, dt);
    p.seg1.position.y = 0.82 + clamp(sep * 0.012, -0.05, 0.18);
    p.seg2.position.y = 0.74 + clamp(sep * 0.02, -0.05, 0.26);
    p.hat.position.y = 0.16 + clamp(sep * 0.014, 0, 0.2);
    p.hat.rotation.z = 0.05 + swayZ * 0.5 + clamp(sep * 0.01, -0.3, 0.3);

    // sleeves flap — nobody's arms are in them
    const flap = 0.5 + speed * 0.5 + (m.state === 'attack' ? 3 : 0);
    p.armL.sh.rotation.x = Math.sin(s.time * 4.1 + m.phase) * 0.35 * flap;
    p.armR.sh.rotation.x = Math.cos(s.time * 3.7 + m.phase) * 0.33 * flap;
    p.armL.el.rotation.x = Math.sin(s.time * 5.3) * 0.4 * flap;
    p.armR.el.rotation.x = Math.cos(s.time * 4.9) * 0.42 * flap;
    // Splayed OUTWARD (note the sign — the old +0.3/-0.3 swung both sleeves in
    // across the body, where the cloak swallowed them) and wide enough that the
    // mittens clear the cone. See the shoulder note in MonsterFactory.buildTotem.
    p.armL.sh.rotation.z = -0.62 + sway * 0.2;
    p.armR.sh.rotation.z = 0.62 - sway * 0.2;

    p.cloak.rotation.x = clamp(sway * 0.12, -0.25, 0.25);
    p.cloak.rotation.z = clamp(swayZ * 0.1, -0.2, 0.2);
    p.mouth.scale.set(1.2 + m.telegraph * 0.4, 0.6 + m.telegraph * 0.9, 0.5);

    m.leanTargetX = 0;
    m.leanTargetZ = 0;
  },

  death(m, dt, s) {
    // the stack gives up: segments splay out and the hat goes flying
    const t = clamp01(m.deadTime / 0.7);
    const p = m.parts;
    p.seg1.rotation.z = lerp(p.seg1.rotation.z, 0.9, t * 0.15);
    p.seg2.rotation.z = lerp(p.seg2.rotation.z, -1.3, t * 0.18);
    p.seg1.position.y = lerp(p.seg1.position.y, 0.55, t * 0.12);
    p.seg2.position.y = lerp(p.seg2.position.y, 0.45, t * 0.12);
    p.hat.position.y = p.hat.position.y + dt * (1.6 - m.deadTime * 2.4);
    p.hat.rotation.z += dt * 7;
  },
};
