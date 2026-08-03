import * as THREE from 'three';
import { EV } from '../core/events.js';
import { Random } from '../core/Random.js';
import { KIND, KINDS } from './Kinds.js';
import { MonsterFactory } from './MonsterFactory.js';
import { Squad } from './Squad.js';
import { WaveDirector } from './WaveDirector.js';
import { BRAINS, think, setState, animateCommon } from './Brains.js';
import { separate, pushOffPlayer, containArena } from './Steering.js';
import {
  Spring1, clamp, clamp01, lerp, smoothstep, easeOutBack,
  turnToward, angleDelta, TAU,
} from './Util.js';

/**
 * The monster subsystem: procedural creatures, their brains, the pack
 * coordination between them, and the wave director that keeps sending more.
 *
 * Split of responsibilities inside `src/ai/`:
 *   MonsterFactory  — geometry and materials, no logic
 *   Brains          — the state machine and every kind's personality
 *   Steering        — seek/arrive/orbit/separation maths
 *   Squad           — attack tokens and the angular slots around the player
 *   WaveDirector    — composition, pacing, spawn placement
 *   AISystem (here) — lifecycle, physics integration, damage arbitration, FX
 *
 * Simulation runs in `fixedUpdate` so behaviour is deterministic and framerate
 * independent; everything cosmetic runs in `update` so it keeps its smoothness
 * (and correctly freezes during hitstop, since `dt` is already time-scaled).
 */

const GRAVITY = -26;          // matches the player's exaggerated gravity
const UP = new THREE.Vector3(0, 1, 0);

export class AISystem {
  static name = 'ai';

  /** Live monster list. Read-only for everyone else. */
  monsters = [];
  aliveCount = 0;

  #unsub = [];
  #musicT = 0;
  #tmp = new THREE.Vector3();

  async init(ctx) {
    this.ctx = ctx;
    // Own RNG stream: consuming the shared one would make monster placement
    // depend on how many numbers other subsystems happened to draw.
    this.rng = new Random(0x5eed01);
    this.arenaRadius = ctx.config?.arena?.radius ?? 21;
    this.playerRadius = ctx.config?.player?.radius ?? 0.36;

    this.factory = new MonsterFactory(ctx);
    this.squad = new Squad(this.rng);
    this.waves = new WaveDirector(this, this.rng);

    // World owns the ground and everything solid standing on it. Both are
    // optional: without world, monsters walk on y=0 inside a plain circle.
    this.world = ctx.get('world') ?? null;
    if (this.world?.arenaRadius) this.arenaRadius = this.world.arenaRadius;

    this.group = new THREE.Group();
    this.group.name = 'monsters';
    ctx.scene.add(this.group);

    this.player = null;
    this.hasPlayer = false;
    this.playerDead = false;
    this.playerPos = new THREE.Vector3();

    // One shared context object handed to every brain call — allocating a
    // fresh one per monster per tick would be thousands of objects a second.
    this.s = {
      sys: this,
      ctx,
      rng: this.rng,
      squad: this.squad,
      fdt: 1 / 60,
      time: 0,
      arenaR: this.arenaRadius,
      player: null,
      playerPos: null,
      playerDead: false,
    };

    const ev = ctx.events;
    this.#unsub.push(ev.on(EV.HIT, this.#onHit));
    this.#unsub.push(ev.on(EV.KILL, this.#onKill));
    this.#unsub.push(ev.on(EV.PLAYER_DIED, this.#onPlayerDied));
  }

  // --- simulation ----------------------------------------------------------

  fixedUpdate(fdt, ctx) {
    const s = this.s;
    this.#syncPlayer();
    s.fdt = fdt;
    s.time = ctx.clock.elapsed;
    s.player = this.player;
    s.playerPos = this.hasPlayer ? this.playerPos : null;
    s.playerDead = this.playerDead;

    this.#arbitrateDamage();
    // The camera goes in so the ring can keep itself out of the lens — see
    // Squad._updateSlots. Read-only; ai never touches the camera.
    this.squad.update(fdt, this.monsters, s.playerPos, ctx.camera?.position ?? null);

    for (let i = 0; i < this.monsters.length; i++) {
      const m = this.monsters[i];
      if (!m.alive) continue;
      m.stagger = m.state === 'stagger' ? Math.max(0, m.staggerFor - m.stateTime) : 0;
      think(m, s);
      BRAINS[m.kind].postThink?.(m, s);
    }

    for (let i = 0; i < this.monsters.length; i++) this.#integrate(this.monsters[i], fdt);

    // Positional separation runs after integration so nothing can ever end a
    // tick overlapping — monsters that interpenetrate look like one blob and
    // make the crowd unreadable.
    separate(this.monsters, s.playerPos, this.playerRadius);

    let alive = 0;
    const w = this.world;
    for (let i = this.monsters.length - 1; i >= 0; i--) {
      const m = this.monsters[i];
      if (w?.collide) {
        // World resolves the wall, the scenery and the props in one call — and
        // a monster shoving a barrel out of its way is free comedy.
        const c = w.collide(m.pos, m.radius);
        const cx = c.x - m.pos.x, cz = c.z - m.pos.z;
        if (cx * cx + cz * cz > 1e-6) {
          m.pos.x = c.x; m.pos.z = c.z;
          // a corpse flung into the fence rebounds rather than sticking to it
          if (!m.alive) {
            const l = Math.sqrt(cx * cx + cz * cz);
            const nx = cx / l, nz = cz / l;
            const vn = m.kb.x * nx + m.kb.z * nz;
            if (vn < 0) { m.kb.x -= nx * vn * 1.5; m.kb.z -= nz * vn * 1.5; }
            if (vn < -3) this.sfx('mon_thud', m.pos, m.pitch, 0.5);
          }
        }
      } else if (containArena(m, this.arenaRadius) && !m.alive) {
        this.sfx('mon_thud', m.pos, m.pitch, 0.5);
      }
      if (m.alive) { alive++; continue; }
      if (this.#corpse(m, fdt)) this.#remove(i);
    }
    this.aliveCount = alive;

    this.waves.update(fdt, s);

    // adaptive music: how much of the arena is currently trying to kill you
    this.#musicT -= fdt;
    if (this.#musicT <= 0) {
      this.#musicT = 0.5;
      let threat = 0;
      for (const m of this.monsters) {
        if (!m.alive) continue;
        threat += 0.14 + m.def.cost * 0.05 + m.telegraph * 0.12;
      }
      ctx.events.emit(EV.MUSIC_INTENSITY, { intensity: clamp01(threat) });
    }
  }

  #syncPlayer() {
    const p = this.ctx.get('combat')?.player;
    if (!p) { this.player = null; this.hasPlayer = false; this.playerDead = false; return; }
    this.player = p;
    const src = p.pos?.isVector3 ? p.pos : p.root?.position;
    if (src) { this.playerPos.copy(src); this.hasPlayer = true; }
    this.playerDead = p.state === 'dead' || (typeof p.health === 'number' && p.health <= 0);
  }

  /**
   * Velocity, gravity, knockback and turning.
   *
   * `driven` monsters (charging, leaping) own their velocity outright — a
   * charge that still gets blended toward a steering target is a charge that
   * curves, and the whole point of the runt is that it cannot curve.
   */
  #integrate(m, fdt) {
    const gy = this.world?.groundHeight ? this.world.groundHeight(m.pos.x, m.pos.z) : 0;
    m.groundY = gy;

    // Combat delivers launch as `vel.y` (it can't know we keep vertical motion
    // separate), so fold it into our own vertical channel.
    if (m.vel.y !== 0) { m.vy += m.vel.y; m.vel.y = 0; m.airborne = true; }

    // vertical
    if (m.airborne || m.vy !== 0 || m.pos.y > gy + 1e-4) {
      m.vy += GRAVITY * fdt;
      m.pos.y += m.vy * fdt;
      m.airborne = true;
      if (m.pos.y <= gy) { m.pos.y = gy; this.#land(m); }
    } else {
      // walk the terrain: relief is only a few centimetres where you fight, but
      // feet floating over it is the kind of thing that reads as "cheap"
      m.pos.y = gy;
    }

    if (m.alive) {
      if (!m.driven) {
        const a = m.def.accel * fdt * (m.airborne ? 0.15 : 1);
        m.vel.x += clamp(m.desired.x - m.vel.x, -a, a);
        m.vel.z += clamp(m.desired.z - m.vel.z, -a, a);
      }
    } else {
      // Corpses slide and grind to a halt. The airborne figure used to be 0.02 —
      // i.e. none — which meant a body kept every metre per second it had when
      // it died for the whole flight. See `#kill` for what that cost.
      const f = m.airborne ? 1.2 : 4.5;
      const k = Math.max(0, 1 - f * fdt);
      m.vel.x *= k; m.vel.z *= k;
    }

    m.pos.x += (m.vel.x + m.kb.x) * fdt;
    m.pos.z += (m.vel.z + m.kb.z) * fdt;

    /*
     * Knockback decays fast on the ground and slowly in the air, so a launched
     * monster actually travels instead of stopping dead mid-flight.
     *
     * Corpses get their own, much higher air decay. Measured: at 0.8 a killed
     * Gnash left the ground carrying 6.7 m/s, kept ~90% of it through a 0.7s
     * flight, bounced, and came to rest 4.4 METRES from where it died and 9.4m
     * from the player — a speck at the far LOD before you had finished the swing.
     * A death you cannot see is not a death you earned.
     */
    const kd = Math.exp(-(m.airborne ? (m.alive ? 0.8 : 1.8) : 7.5) * fdt);
    m.kb.x *= kd; m.kb.z *= kd;
    if (Math.abs(m.kb.x) < 0.01) m.kb.x = 0;
    if (Math.abs(m.kb.z) < 0.01) m.kb.z = 0;

    if (m.alive) {
      const step = m.def.turnRate * m.turnScale * fdt;
      const next = turnToward(m.yaw, m.faceYaw, step);
      m.turnRateActual = step > 1e-5 ? clamp(angleDelta(m.yaw, next) / step, -1, 1) : 0;
      m.yaw = next;
    }
  }

  #land(m) {
    const impact = -m.vy;
    m.vy = 0;
    m.airborne = false;
    if (!m.alive && impact > 3.2) {
      // corpses bounce once or twice — a body that stops dead reads as a bug
      m.vy = impact * 0.38;
      m.airborne = true;
      m.spinX *= 0.6; m.spinZ *= 0.6;
    }
    if (impact > 1.5) {
      m.anim.squash.impulse(-clamp(impact * 2.2, 0, 26));
      this.burst(m.pos, 'dust', Math.min(10, 2 + impact));
      this.sfx('mon_land', m.pos, m.pitch * 0.9, clamp(impact * 0.12, 0.2, 0.9));
    }
  }

  #corpse(m, fdt) {
    m.deadTime += fdt;
    m.tiltX += m.spinX * fdt;
    m.tiltZ += m.spinZ * fdt;
    const damp = Math.exp(-(m.airborne ? 0.6 : 6) * fdt);
    m.spinX *= damp;
    m.spinZ *= damp;
    // The flop. Once the bouncing is over, ease the body down onto its side
    // instead of letting the spin simply stop wherever it happened to be. Kinds
    // whose own death choreography claims the final pose (the baron topples like
    // a felled statue) opt out with `flop: false`.
    if (m.flops && !m.airborne && m.deadTime > 0.12) {
      const k = 1 - Math.exp(-7 * fdt);
      m.tiltZ += (m.restTiltZ - m.tiltZ) * k;
      m.tiltX += (m.restTiltX - m.tiltX) * k;
    }
    if (m.deadTime > m.corpseLife) {
      // never pops out: shrinks into a puff
      m.deathScale -= fdt / 0.36;
      if (!m.poofed && m.deathScale < 0.85) {
        m.poofed = true;
        this.burst(m.pos, 'poof', 14);
        this.sfx('mon_poof', m.pos, m.pitch * 1.2, 0.7);
      }
      if (m.deathScale <= 0.02) return true;
    }
    return false;
  }

  // --- presentation --------------------------------------------------------

  update(dt, ctx) {
    const s = this.s;
    s.time = ctx.clock.elapsed;
    // Re-read the player before anything is posed. `ai.update` runs before
    // `combat.update`, so this is the player's *settled* position from the end
    // of last frame — the freshest one that exists — and resolving against it
    // here rather than only in fixedUpdate is what stops a monster being drawn
    // with the player standing inside it.
    this.#syncPlayer();
    s.player = this.player;
    s.playerPos = this.hasPlayer ? this.playerPos : null;
    s.playerDead = this.playerDead;
    if (this.hasPlayer && !this.playerDead) {
      pushOffPlayer(this.monsters, this.playerPos, this.playerRadius);
    }

    for (let i = 0; i < this.monsters.length; i++) {
      const m = this.monsters[i];
      const brain = BRAINS[m.kind];
      // Per-frame scale channels. They MUST be reset here: they are an output
      // buffer that each stage multiplies into, not persistent state. Kinds
      // like the blob rewrite them every frame and never noticed, but the
      // stilt, totem and baron don't touch them — leaving the spawn pop's
      // `*=` to compound frame after frame until the monster is a 600-metre
      // sliver. (It did. For every single capture of this game so far.)
      m.scaleX = 1; m.scaleY = 1; m.scaleZ = 1;
      brain.animate?.(m, dt, s);
      if (!m.alive) brain.death?.(m, dt, s);
      else if (m.state === 'gloat') this.#gloat(m, dt, s);
      if (m.state === 'spawn') this.#entrance(m);
      animateCommon(m, dt, s);
    }
  }

  /** Bursting out of the ground: squashed, stretched, then an overshooting pop. */
  #entrance(m) {
    const p = clamp01(m.stateTime / m.spawnTime);
    const e = easeOutBack(p, 2.4);
    m.visualY = -m.height * (1 - e) * 0.9;
    const sm = smoothstep(p);
    m.scaleX *= lerp(0.66, 1, sm);
    m.scaleZ *= lerp(0.66, 1, sm);
    m.scaleY *= lerp(1.55, 1, sm);
  }

  /** Victory dance. Badly synchronised on purpose. */
  #gloat(m, dt, s) {
    const t = s.time * 6 + m.gloatPhase;
    m.visualY = Math.abs(Math.sin(t)) * 0.22;
    m.tiltZ = Math.sin(t * 0.5) * 0.12;
    if (Math.sin(t) < 0 && m.lastGloat >= 0) m.anim.squash.impulse(-6);
    m.lastGloat = Math.sin(t);
  }

  // --- spawning ------------------------------------------------------------

  /**
   * @param {object|null} boss  when set, this spawn is the finale's headliner:
   *   {scale, healthMul, massMul}. Applied as multipliers on top of the kind's
   *   authored values so the boss stays recognisably the same creature.
   */
  spawn(kind, x, z, boss = null) {
    const def = KINDS[kind];
    if (!def) return null;
    const rng = this.rng;
    const v = rng.int(0, def.palettes.length - 1);
    const pal = def.palettes[v];
    const built = this.factory.build(kind, pal, v, rng);
    const root = built.root;
    // YXZ keeps yaw independent of the tumble axes, so a spinning corpse still
    // faces sensibly and a leaning monster doesn't shear.
    root.rotation.order = 'YXZ';

    // The kind's authored size against the 1.8m player, times a little per-
    // individual variance. Both `radius` and `height` are authored in build
    // units, so everything downstream scales with it automatically.
    const jitter = boss ? 1 : rng.range(0.93, 1.09);
    const sizeScale = (def.scale ?? 1) * jitter * (boss?.scale ?? 1);
    const radius = def.radius * sizeScale;
    // Nudge off anything already standing here. Separation would fix it a tick
    // later anyway, but a monster that erupts *through* another one is exactly
    // the kind of thing a player notices.
    for (let pass = 0; pass < 4; pass++) {
      let moved = false;
      for (const o of this.monsters) {
        if (!o.alive) continue;
        const dx = x - o.pos.x, dz = z - o.pos.z;
        const min = radius + o.radius + 0.15;
        const d2 = dx * dx + dz * dz;
        if (d2 >= min * min) continue;
        const d = Math.sqrt(d2) || 1e-3;
        const push = (min - d) / d;
        x += dx * push; z += dz * push;
        moved = true;
      }
      if (!moved) break;
    }
    const lim = this.arenaRadius - radius - 0.1;
    const rr = Math.hypot(x, z);
    if (rr > lim) { x = (x / rr) * lim; z = (z / rr) * lim; }

    const yaw = Math.atan2(x, z) + Math.PI;  // face the middle of the arena

    const bangColor = kind === KIND.BARON ? '#ffd76a' : '#ffe14a';
    const bang = this.factory.bang(bangColor);
    root.add(bang);
    built.parts.bang = bang;

    const tele = this.factory.telegraph(pal.accent ?? '#ffab3c');
    this.group.add(tele.group);

    const eyeL = built.parts.eyeL, eyeR = built.parts.eyeR;
    const m = {
      // --- public contract (ARCHITECTURE §9) ---
      root,
      kind,
      alive: true,
      health: def.maxHealth * (boss?.healthMul ?? 1),
      maxHealth: def.maxHealth * (boss?.healthMul ?? 1),
      pos: new THREE.Vector3(x, 0, z),
      vel: new THREE.Vector3(),
      yaw,
      radius,
      state: 'spawn',
      stateTime: 0,
      telegraph: 0,
      stagger: 0,
      parts: built.parts,

      // --- internals ---
      __ai: true,
      def,
      height: built.height * sizeScale,
      // The same height in ROOT-LOCAL units. Anything parented under `root`
      // (the "!" mark) is already inside the size scale, so using the world
      // height there would apply the factor twice.
      heightLocal: built.height,
      // Mass tracks the individual jitter only, NOT the kind's authored scale.
      // Sizing the roster against the player shrank every `scale` below 1, and
      // mass is the denominator of every knockback in the game — folding the
      // art decision into it silently made everything 25% lighter and turned
      // deaths into a rocket launch.
      // Boss mass is raised so the player cannot simply knock him across the
      // arena and kite him; he has to be fought where he stands.
      mass: def.mass * jitter * (boss?.massMul ?? 1),
      sizeScale,
      pitch: clamp(1.55 - def.radius, 0.62, 1.35) * rng.range(0.95, 1.06),
      phase: rng.range(0, TAU),
      spawnBias: rng.range(0, TAU),
      spawnTime: 0.62,

      kb: new THREE.Vector3(),
      desired: new THREE.Vector3(),
      faceYaw: yaw,
      vy: 0,
      airborne: false,
      driven: false,
      turnScale: 1,
      turnRateActual: 0,

      visualY: 0,
      tiltX: 0, tiltZ: 0,
      scaleX: 1, scaleY: 1, scaleZ: 1,
      boss: !!boss,
      bossName: boss?.name ?? null,
      leanTargetX: 0, leanTargetZ: 0,
      deathScale: 1,
      deadTime: 0,
      // Beat structure: ~0.75s of launch and tumble, ~0.4s lying there, then
      // 0.36s of deflate-and-poof. It was 1.55 + 0.42, and the tracked corpse
      // spent the last 0.55s of that completely inert — a dead frame at the end
      // of the most important animation in the game.
      corpseLife: 1.12,
      spinX: 0, spinZ: 0,
      restTiltZ: 0, restTiltX: 0, flops: true,
      poofed: false,
      lastGloat: 0,
      gloatPhase: 0,

      hasToken: false,
      usingToken: false,
      wantToken: false,
      starved: 0,
      slotAngle: 0,
      slotInit: false,
      circleDir: rng.sign(),
      engaged: false,
      fledOnce: false,
      attackCd: rng.range(0.2, 1.0),
      feintCd: rng.range(1.5, 5),
      idleFor: rng.range(0.6, 2.2),
      staggerFor: def.staggerTime,
      wanderX: x, wanderZ: z,
      bangT: 0,
      hitDone: false,
      dustAcc: 0,
      lastHitX: 0, lastHitZ: 0,
      groundY: 0,
      teleOffset: 1.2,
      teleRadius: 1.6,
      tele,
      bangColor,
      bangHot: false,
      fidgetT: rng.range(0.4, 1.4),

      anim: {
        squash: new Spring1(0, 165, 15),
        leanX: new Spring1(0, 85, 12),
        leanZ: new Spring1(0, 85, 12),
        // the two eyes get slightly different constants so they never move in
        // perfect unison — that mismatch is what sells "googly"
        eyeLX: new Spring1(0, 250, 12), eyeLY: new Spring1(0, 250, 12),
        eyeRX: new Spring1(0, 215, 10), eyeRY: new Spring1(0, 215, 10),
        eyePop: new Spring1(0, 200, 9),
        blinkT: rng.range(1.5, 5.5),
        lidBaseL: eyeL?.lidBase ?? 0,
        lidBaseR: eyeR?.lidBase ?? 0,
        gait: rng.range(0, TAU),
        prevPhase: 0,
        prevY: 0,
      },
    };

    // Anything big enough to cast also receives: a monster standing in the
    // baron's shadow should darken, or the pack reads as pasted-on decals.
    root.traverse((o) => { if (o.isMesh && o.castShadow) o.receiveShadow = true; });

    const gy = this.world?.groundHeight ? this.world.groundHeight(x, z) : 0;
    m.pos.y = gy;
    m.groundY = gy;
    root.position.set(x, gy, z);
    root.rotation.y = yaw;
    this.group.add(root);
    this.monsters.push(m);

    BRAINS[kind].init?.(m);
    setState(m, 'spawn', this.s);

    // the arrival itself: dirt, a startled noise, and a thump you can feel
    this.burst(m.pos, 'spawn', 16);
    this.ctx.events.emit(EV.IMPACT, {
      point: this.#vec(m.pos), normal: UP, kind: 'spawn',
      scale: 0.8 + def.radius, color: pal.accent ?? '#ffab3c',
    });
    this.sfx('mon_spawn', m.pos, m.pitch, 0.85);
    this.shake(m, 0.12 + def.mass * 0.03, 0.22, 20);

    this.aliveCount++;
    return m;
  }

  #remove(index) {
    const m = this.monsters[index];
    this.monsters.splice(index, 1);
    m.root.removeFromParent();
    m.tele.group.removeFromParent();
    // per-monster materials only: shared kind materials stay in the factory
    m.tele.ringMat.dispose();
    m.tele.fillMat.dispose();
    m.tele.chevMat?.dispose();
    m.tele.orbMat.dispose();
    m.parts.tell?.mat.dispose();
    m.parts.bang?.userData.mat.dispose();
    m.parts.bang?.userData.outlineMat.dispose();
    m.parts.pips?.mat.dispose();
  }

  // --- damage --------------------------------------------------------------

  /**
   * The sanctioned way for anyone to hurt a monster — combat looks for exactly
   * this method and defers to it rather than touching `health` itself, so
   * armour, death choreography and the kill announcement all live in one place.
   */
  damageMonster(m, amount, opts = {}) {
    if (!m || !m.__ai || !m.alive) return false;
    const heavy = !!opts.heavy;
    // The baron's plate turns light blows into noise and a scratch. It is the
    // one enemy you have to actually fight instead of mashing.
    const dmg = (m.def.id === KIND.BARON && !heavy) ? amount * 0.55 : amount;
    m.health = Math.max(0, m.health - dmg);
    // The boss bar is the only readout of how a nine-health-bar fight is going,
    // so it is pushed on every blow rather than polled.
    if (m.boss) {
      this.ctx.events.emit(EV.BOSS_HEALTH, {
        monster: m,
        health01: m.maxHealth > 0 ? m.health / m.maxHealth : 0,
      });
    }
    if (m.health <= 0) this.#kill(m, m.lastHitX, m.lastHitZ, heavy, true);
    return true;
  }

  /** Safety net: something reduced a monster's health without telling us. */
  #arbitrateDamage() {
    for (let i = 0; i < this.monsters.length; i++) {
      const m = this.monsters[i];
      if (m.alive && m.health <= 0) this.#kill(m, m.lastHitX, m.lastHitZ, false, true);
    }
  }

  #onHit = (p) => {
    const m = p?.target;
    if (!m || !m.__ai || !m.alive) return;

    // direction of the blow: prefer what combat sent, else away from the hit
    let dx = p.dir?.x ?? 0, dz = p.dir?.z ?? 0;
    if (!dx && !dz) {
      dx = m.pos.x - (p.point?.x ?? this.playerPos.x);
      dz = m.pos.z - (p.point?.z ?? this.playerPos.z);
    }
    const len = Math.sqrt(dx * dx + dz * dz) || 1;
    dx /= len; dz /= len;
    m.lastHitX = dx; m.lastHitZ = dz;

    const heavy = !!p.heavy;

    // Armour: light hits ring off the baron instead of interrupting him. He is
    // the one enemy you have to respect rather than mash.
    if (m.def.id === KIND.BARON && !heavy && m.state !== 'stuck' && m.state !== 'recover') {
      m.anim.squash.impulse(-5);
      m.anim.pauldron?.impulse(7);
      this.ctx.events.emit(EV.DEFLECT, { target: m, point: p.point ?? this.#vec(m.pos) });
      this.sfx('mon_clang', m.pos, m.pitch * 1.1, 0.8);
      m.kb.x += dx * 1.2; m.kb.z += dz * 1.2;
      return;
    }

    const knock = (typeof p.knockback === 'number' ? p.knockback : (heavy ? 11 : 4.5));
    // Same reason as the death launch: knockback on an *airborne* monster decays
    // an order of magnitude slower, so an unclamped light hit on the lightest
    // kind sent it eight metres. Ceiling it and the hit still shoves hard.
    const scale = clamp(knock / (0.55 + m.mass * 0.42), 0, 9.5);
    m.kb.x += dx * scale;
    m.kb.z += dz * scale;
    m.anim.squash.impulse(heavy ? -30 : -17);
    m.anim.eyePop.impulse(heavy ? 16 : 9);

    if (heavy && m.mass < 2.2) { m.vy = Math.max(m.vy, 3.6); m.airborne = true; }

    // combat may have already written a stagger duration; take the longer one
    m.staggerFor = Math.max(m.def.staggerTime * (heavy ? 1.7 : 1), m.stagger || 0);
    setState(m, 'stagger', this.s);
    this.sfx('mon_hurt', m.pos, m.pitch * this.rng.range(1.0, 1.15), 0.9);
  };

  #onKill = (p) => {
    const m = p?.target;
    if (!m || !m.__ai || !m.alive) return;
    // announce = false: this death was announced by whoever emitted the event
    this.#kill(m, p.dir?.x, p.dir?.z, !!p.overkill, false);
  };

  #onPlayerDied = () => {
    this.playerDead = true;
    for (const m of this.monsters) {
      if (m.alive && m.engaged) setState(m, 'gloat', this.s);
    }
  };

  /** Death is a physical overreaction: launched, spinning, then deflated. */
  #kill(m, dirX, dirZ, overkill, announce) {
    if (!m.alive) return;
    m.alive = false;
    m.state = 'die';
    m.stateTime = 0;
    m.deadTime = 0;
    m.telegraph = 0;
    m.engaged = false;
    m.health = 0;
    this.squad.release(m);
    if (m.tele) m.tele.group.visible = false;
    if (m.parts.tell) m.parts.tell.mesh.visible = false;
    if (m.parts.bang) m.parts.bang.visible = false;

    let dx = dirX ?? m.lastHitX ?? 0;
    let dz = dirZ ?? m.lastHitZ ?? 0;
    if (!dx && !dz) {
      dx = m.pos.x - this.playerPos.x;
      dz = m.pos.z - this.playerPos.z;
    }
    const len = Math.sqrt(dx * dx + dz * dz) || 1;
    dx /= len; dz /= len;

    /*
     * Deliberately over the top — but *bounded*, and bounded UP rather than OUT.
     *
     * The clamp used to be (2.6, 7.2) horizontal against a 5.4 m/s launch, and
     * tracking a corpse frame by frame showed what that buys: an apex of 0.84m
     * (barely a hop) and 4.4m of ground covered. The body reads as sliding away
     * backwards, not as being launched, and it ends up too far off to watch.
     *
     * Halving the horizontal and raising the vertical to a ~1.5m apex inverts
     * the arc: the body goes UP, hangs, tumbles, and comes down near enough to
     * the kill that the camera never has to chase it.
     */
    /*
     * A body must be thrown by the BLOW, not by whatever it happened to be doing
     * when the blow landed.
     *
     * This was the actual cause of "the corpse ends up somewhere across the
     * arena", and it hid behind the knockback clamp for two passes. Tracked
     * frame by frame: a Gnash killed while walking in carried 4.6 m/s of its own
     * approach velocity into the death, airborne friction was 0.02 (i.e. none),
     * and it flew 4.4 metres in the direction it had been WALKING. The knockback
     * — the whole physical statement of the hit — was a rounding error on top of
     * it. Kill one mid-charge and it left at 12.5 m/s.
     *
     * A quarter of it, hard-capped at 2 m/s, is the right amount: a charging
     * monster still carries through and a strolling one does not fly.
     */
    const sp = Math.sqrt(m.vel.x * m.vel.x + m.vel.z * m.vel.z);
    if (sp > 1e-3) {
      const keep = Math.min(0.25, 2.0 / sp);
      m.vel.x *= keep; m.vel.z *= keep;
    }

    const power = clamp((overkill ? 8.0 : 5.8) / (0.5 + m.mass * 0.5), 2.2, 5.0);
    m.kb.x += dx * power;
    m.kb.z += dz * power;
    // Up more than out: the arc is what reads as a launch, and it keeps the body
    // inside the frame while it tumbles.
    m.vy = Math.max(m.vy, 8.4 + this.rng.range(0, 1.6));
    m.airborne = true;
    m.spinX = this.rng.range(-11, 11);
    m.spinZ = this.rng.range(-11, 11);
    m.anim.squash.impulse(22);
    // Where the body ends up LYING. Damped toward in `#corpse` once it stops
    // bouncing: left to the spin damping alone a corpse comes to rest bolt
    // upright, which reads as "the monster switched off", not as a death.
    m.restTiltZ = this.rng.sign() * this.rng.range(1.15, 1.55);
    m.restTiltX = this.rng.range(-0.3, 0.45);
    m.flops = BRAINS[m.kind]?.flop !== false;

    // When we resolved the death ourselves (via damageMonster), nobody else has
    // told the world about it — ui, vfx and audio all key off this event.
    if (announce) {
      this.ctx.events.emit(EV.KILL, {
        target: m, point: m.pos.clone(), dir: new THREE.Vector3(dx, 0, dz), overkill,
      });
    }

    this.burst(m.pos, 'kill', 20);
    this.ctx.events.emit(EV.IMPACT, {
      point: this.#vec(m.pos), normal: UP, kind: 'kill',
      scale: 1.0 + m.def.radius, color: m.def.palettes[0].body,
    });
    this.sfx('mon_die', m.pos, m.pitch * this.rng.range(0.92, 1.08), 1.0);
    this.shake(m, 0.2, 0.26, 22);

    let alive = 0;
    for (const o of this.monsters) if (o.alive) alive++;
    this.aliveCount = alive;
  }

  // --- attacks against the player -----------------------------------------

  /** Cone check in front of the monster. `halfArc` in radians. */
  hitPlayerCone(m, reach, halfArc, damage, knock) {
    if (!this.hasPlayer || this.playerDead) return false;
    // i-frames are deliberately NOT checked here: combat turns a hit on a
    // dodging player into a "perfect dodge" reward, and swallowing it silently
    // would rob the player of that feedback.
    const dx = this.playerPos.x - m.pos.x;
    const dz = this.playerPos.z - m.pos.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d > reach + this.playerRadius) return false;
    if (halfArc < Math.PI && d > 1e-3) {
      const fx = -Math.sin(m.yaw), fz = -Math.cos(m.yaw);
      if ((dx * fx + dz * fz) / d < Math.cos(halfArc)) return false;
    }
    const inv = 1 / (d || 1);
    return this.#landPlayerHit(m, damage, knock, dx * inv, dz * inv);
  }

  /** Circular check around an arbitrary point — slams, topples, shockwaves. */
  hitPlayerAt(m, x, z, radius, damage, knock) {
    if (!this.hasPlayer || this.playerDead) return false;
    const dx = this.playerPos.x - x, dz = this.playerPos.z - z;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d > radius + this.playerRadius) return false;
    let ox = this.playerPos.x - m.pos.x, oz = this.playerPos.z - m.pos.z;
    const l = Math.sqrt(ox * ox + oz * oz) || 1;
    return this.#landPlayerHit(m, damage, knock, ox / l, oz / l);
  }

  /**
   * Deliver a landed monster attack.
   *
   * Combat owns the player, so we ask it rather than writing health ourselves:
   * `damagePlayer` handles i-frames, knockback, hit reaction and the damaged/died
   * events, and returns false when the hit was dodged. Only if that entry point
   * doesn't exist do we fall back to the event, and even then we check whether
   * anything actually applied it before touching health — no double damage in
   * any configuration.
   */
  #landPlayerHit(m, damage, knock, dx, dz) {
    const p = this.player;
    const point = new THREE.Vector3(this.playerPos.x, this.playerPos.y + 1.05, this.playerPos.z);
    const dir = new THREE.Vector3(dx, 0, dz);
    const heavy = damage >= 18;
    const ev = this.ctx.events;
    const combat = this.ctx.get('combat');

    let landed;
    if (typeof combat?.damagePlayer === 'function') {
      landed = combat.damagePlayer({ amount: damage, from: m, point, knockback: knock, heavy });
    } else if (p.invulnerable) {
      ev.emit(EV.DEFLECT, { target: p, point, perfect: true });
      return false;
    } else {
      const before = typeof p.health === 'number' ? p.health : null;
      // Discrete-event payloads are the one place allocation is fine: they
      // happen a few times a second and listeners may retain them.
      ev.emit(EV.HIT, {
        attacker: m, target: p, point, normal: dir.clone().negate(),
        damage, heavy, dir, knockback: knock,
      });
      if (before !== null && p.health >= before) {
        p.health = Math.max(0, p.health - damage);
        ev.emit(EV.PLAYER_DAMAGED, { amount: damage, from: m, point, health: p.health });
        if (p.health <= 0 && p.state !== 'dead') ev.emit(EV.PLAYER_DIED, { from: m });
      }
      landed = true;
    }
    // A dodged hit is combat's story to tell (it emits the deflect); we just
    // don't claim the impact.
    if (!landed) return false;

    ev.emit(EV.IMPACT, { point, normal: dir, kind: 'monsterHit', scale: 1 + damage * 0.03, color: '#ff6a3c' });
    ev.emit(EV.SHAKE, { amplitude: 0.24 + damage * 0.012, duration: 0.26, frequency: 32 });
    ev.emit(EV.HITSTOP, { duration: heavy ? 0.075 : 0.045 });
    this.sfx('monster_hit_player', this.playerPos, 1, 1);

    // give the player a beat before the next monster commits
    this.squad.cadence = Math.max(this.squad.cadence, 0.45);
    return true;
  }

  // --- effect helpers (used by the brains) ---------------------------------

  /**
   * Event payloads carry a copy, never a live monster vector.
   *
   * §7 forbids per-frame allocation, and this isn't it: these fire on discrete
   * events (a hit, a step, a puff of dust) at a few tens per second total. The
   * alternative — handing out a pooled vector — silently corrupts any listener
   * that holds on to a position for longer than one frame, which is exactly
   * what a particle emitter or a decal does.
   */
  #vec(src) { return src.clone(); }

  #audible(pos) {
    if (!this.hasPlayer) return true;
    const dx = pos.x - this.playerPos.x, dz = pos.z - this.playerPos.z;
    return dx * dx + dz * dz < 26 * 26;
  }

  sfx(id, pos, pitch = 1, gain = 1) {
    if (!this.#audible(pos)) return;
    this.ctx.events.emit(EV.SOUND, { id, position: this.#vec(pos), pitch, gain });
  }

  foot(m, gain, pitch) {
    if (!this.hasPlayer) return;
    const dx = m.pos.x - this.playerPos.x, dz = m.pos.z - this.playerPos.z;
    if (dx * dx + dz * dz > 196) return;   // footsteps are a close-range detail
    this.sfx('mon_step', m.pos, pitch, gain * 0.5);
  }

  burst(pos, kind, count = 8) {
    this.ctx.events.emit(EV.BURST, { position: this.#vec(pos), count, kind });
  }

  /** Accumulated so a continuous effect emits a few bursts, not sixty a second. */
  dust(m, amount, dt) {
    m.dustAcc += amount * dt * 26;
    if (m.dustAcc >= 1) {
      m.dustAcc = 0;
      this.burst(m.pos, 'dust', 4);
    }
  }

  impactGround(m, scale, color, radius = 1) {
    this.#tmp.set(
      m.pos.x - Math.sin(m.yaw) * radius * 0.6,
      (m.groundY ?? 0) + 0.02,
      m.pos.z - Math.cos(m.yaw) * radius * 0.6,
    );
    this.ctx.events.emit(EV.IMPACT, {
      point: this.#vec(this.#tmp), normal: UP, kind: 'ground', scale, color,
    });
    this.burst(this.#tmp, 'dust', 8);
  }

  /** Shake falls off with distance — a monster stomping across the arena
   *  should not rattle the camera as hard as one standing next to you. */
  shake(m, amplitude, duration, frequency) {
    if (!this.hasPlayer) return;
    const dx = m.pos.x - this.playerPos.x, dz = m.pos.z - this.playerPos.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    const falloff = clamp01(1 - d / 14);
    const amp = amplitude * falloff * falloff;
    if (amp < 0.015) return;
    this.ctx.events.emit(EV.SHAKE, { amplitude: amp, duration, frequency });
  }

  emitWaveStart(wave, count, meta = null) {
    this.ctx.events.emit(EV.WAVE_START, {
      wave, count,
      final: meta?.final ?? 0,
      isBoss: !!meta?.isBoss,
      title: meta?.title ?? null,
    });
    // The finale announces itself a fifth lower. Same cue, different weight.
    this.ctx.events.emit(EV.SOUND, { id: 'wave_start', pitch: meta?.isBoss ? 0.72 : 1, gain: 0.9 });
  }

  emitWaveClear(wave, final = 0) {
    this.ctx.events.emit(EV.WAVE_CLEAR, { wave, final });
    this.ctx.events.emit(EV.SOUND, { id: 'wave_clear', pitch: 1, gain: 0.9 });
    this.ctx.events.emit(EV.MUSIC_INTENSITY, { intensity: 0.15 });
  }

  emitBossSpawn(monster, name) {
    this.ctx.events.emit(EV.BOSS_SPAWN, { monster, name });
    this.ctx.events.emit(EV.SHAKE, { amplitude: 0.5, duration: 0.9, frequency: 14 });
    this.ctx.events.emit(EV.MUSIC_INTENSITY, { intensity: 1 });
  }

  emitGameWon(wave) {
    this.ctx.events.emit(EV.GAME_WON, { wave, endless: false });
    this.ctx.events.emit(EV.MUSIC_INTENSITY, { intensity: 0.1 });
  }

  // --- debug / external control -------------------------------------------

  /** Wipe the field (used by restart flows). */
  clear() {
    for (let i = this.monsters.length - 1; i >= 0; i--) this.#remove(i);
    this.aliveCount = 0;
    this.squad.reset();
    this.waves.reset();
  }

  dispose() {
    for (const un of this.#unsub) un();
    this.#unsub.length = 0;
    for (let i = this.monsters.length - 1; i >= 0; i--) this.#remove(i);
    this.group?.removeFromParent();
    this.factory?.dispose();
  }
}
