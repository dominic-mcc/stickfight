import * as THREE from 'three';
import { Spring1, Spring3, smoothstep, clamp } from './Spring.js';

/**
 * Procedural animation for AI-owned creatures.
 *
 * The monsters are generated in code by `ai`, so there is no rig contract to
 * lean on — just a bag of named Object3Ds. Rather than demand a schema (which
 * would couple two subsystems that are being written in parallel), this
 * classifies whatever it is handed by name and degrades to "the whole body" if
 * it recognises nothing. A monster with no `parts` still breathes, squashes on
 * landing and telegraphs, because those all run on the body node.
 *
 * Everything is written as a delta from the rest transform captured on first
 * sight, so `ai` keeps ownership of the layout and can rebuild parts freely.
 * The root transform is never touched.
 */

const ROLE_PATTERNS = [
  [/head|skull|face|dome/i, 'head'],
  [/jaw|mouth|maw|beak/i, 'jaw'],
  [/eye/i, 'eye'],
  [/tail|stinger/i, 'tail'],
  [/(ear|antenna|horn|spike|crest|fin|frill)/i, 'crest'],
  [/(arm|claw|hand|pincer)/i, 'arm'],
  [/(leg|foot|feet|paw|hoof)/i, 'leg'],
  [/(wing)/i, 'wing'],
  [/(body|torso|chest|core|belly|blob|shell|abdomen|main)/i, 'body'],
];

function roleOf(name) {
  for (const [re, role] of ROLE_PATTERNS) if (re.test(name)) return role;
  return null;
}

/** Is this part on the character's left? Used to counter-phase limb pairs. */
function sideOf(name, obj) {
  if (/(left|_l\b|l$)/i.test(name)) return -1;
  if (/(right|_r\b|r$)/i.test(name)) return 1;
  return obj && obj.position ? Math.sign(obj.position.x) || 1 : 1;
}

const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'ZYX');

class MonsterState {
  constructor(monster, seed) {
    this.phase = seed * 6.28318;
    this.seed = seed;
    this.squash = new Spring1(11, 0.30);       // landing pop, deliberately springy
    this.recoil = new Spring3(13, 0.28, 0.9);  // hit reaction, very underdamped
    this.lean = new Spring3(6.5, 0.55, 0.7);   // inertial lag of the mass
    this.telegraph = new Spring1(9, 0.42);
    this.death = new Spring1(4.2, 0.34);
    this.prevY = monster.pos ? monster.pos.y : 0;
    this.prevVy = 0;
    this.prevTelegraph = 0;
    this.prevStagger = 0;
    this.prevAlive = true;
    this.stride = 0;
    this.groups = { body: [], head: [], jaw: [], eye: [], tail: [], crest: [], arm: [], leg: [], wing: [], other: [] };
    this.rest = new Map();
    this.classify(monster);
  }

  /** Snapshot rest transforms and bucket parts by role. Runs once per monster. */
  classify(monster) {
    const parts = monster.parts;
    const add = (name, obj) => {
      if (!obj || !obj.isObject3D) return;
      if (this.rest.has(obj)) return;
      this.rest.set(obj, {
        p: obj.position.clone(), q: obj.quaternion.clone(), s: obj.scale.clone(),
        side: sideOf(name, obj), phase: this.rest.size * 0.9,
      });
      const role = roleOf(name);
      (this.groups[role] ?? this.groups.other).push(obj);
    };

    if (parts && typeof parts === 'object') {
      if (Array.isArray(parts)) parts.forEach((o, i) => add(o?.name || `part${i}`, o));
      else for (const k in parts) add(k || parts[k]?.name || '', parts[k]);
    }

    // No usable parts: drive the root's first child, which is whatever mesh ai
    // built. Still never the root itself — that transform belongs to ai.
    if (this.rest.size === 0 && monster.root?.children?.length) {
      for (const c of monster.root.children) add(c.name || 'body', c);
      if (this.groups.body.length === 0) {
        this.groups.body = monster.root.children.filter((c) => c.isObject3D).slice(0, 1);
      }
    }
    if (this.groups.body.length === 0 && this.rest.size > 0) {
      // biggest part by scale is almost always the torso
      let best = null, bestV = -1;
      for (const [obj, r] of this.rest) {
        const v = r.s.x * r.s.y * r.s.z;
        if (v > bestV) { bestV = v; best = obj; }
      }
      if (best) this.groups.body.push(best);
    }
  }
}

export class MonsterPoser {
  constructor() {
    /** @type {WeakMap<object, MonsterState>} */
    this.states = new WeakMap();
    this.counter = 0;
    this.time = 0;
  }

  advance(dt) { this.time += dt; }

  /**
   * Pose one creature. Safe to call every frame on every monster, including
   * dead ones — the collapse is part of the animation.
   */
  pose(monster, dt) {
    if (!monster || !monster.root) return;
    let st = this.states.get(monster);
    if (!st) {
      st = new MonsterState(monster, (this.counter++ * 0.6180339887) % 1);
      this.states.set(monster, st);
    }

    const t = this.time + st.phase;
    const speed = monster.vel ? Math.hypot(monster.vel.x, monster.vel.z) : 0;
    const alive = monster.alive !== false;

    // --- event detection ---------------------------------------------------
    const vy = monster.vel ? monster.vel.y : (monster.pos ? (monster.pos.y - st.prevY) / Math.max(dt, 1e-4) : 0);
    if (st.prevVy < -2.2 && vy > -0.4) {
      // just stopped falling: pop the squash spring hard
      st.squash.kick(-Math.min(9, Math.abs(st.prevVy) * 1.15));
    }
    st.prevVy = vy;
    if (monster.pos) st.prevY = monster.pos.y;

    const tele = clamp(monster.telegraph ?? 0, 0, 1);
    if (st.prevTelegraph > 0.55 && tele < 0.12) {
      // release frame: everything that was wound back snaps forward
      st.recoil.kick(-14, 0, 0);
      st.squash.kick(4.5);
    }
    st.prevTelegraph = tele;

    const stagger = monster.stagger ?? 0;
    if (stagger > st.prevStagger + 0.001) {
      const k = clamp(stagger, 0, 1);
      st.recoil.kick(11 * k, (st.seed - 0.5) * 9 * k, 6 * k);
      st.squash.kick(3.5 * k);
    }
    st.prevStagger = stagger;

    if (st.prevAlive && !alive) { st.recoil.kick(9, 5, 7); st.squash.kick(5); }
    st.prevAlive = alive;

    // --- springs -----------------------------------------------------------
    const squash = st.squash.update(dt, 0);
    st.recoil.update(dt, 0, 0, 0);
    st.telegraph.update(dt, tele);
    const dead = st.death.update(dt, alive ? 0 : 1);

    // lag the body behind the movement direction: turns overshoot, stops rock
    let lx = 0, lz = 0;
    if (monster.vel) {
      const yaw = monster.yaw ?? 0;
      const c = Math.cos(-yaw), s = Math.sin(-yaw);
      const fx = monster.vel.x * c - monster.vel.z * s;
      const fz = monster.vel.x * s + monster.vel.z * c;
      lx = clamp(-fz * 0.055, -0.4, 0.4);      // lean into forward motion
      lz = clamp(-fx * 0.055, -0.4, 0.4);
    }
    st.lean.update(dt, lx, lz * 0.6, lz);

    // --- pose --------------------------------------------------------------
    const wob = Math.sin(t * 2.1) * 0.045 + Math.sin(t * 3.7 + 1.1) * 0.022;
    const breathe = Math.sin(t * 1.75) * 0.5 + 0.5;
    // gait: bob at twice the stride frequency, like a real quadruped
    st.stride += dt * (0.9 + speed * 1.35);
    const gait = Math.sin(st.stride * 6.0);
    const gaitAmp = smoothstep(0.05, 2.5, speed);
    const teleAmt = st.telegraph.x;
    const shiver = teleAmt > 0.45 ? Math.sin(t * 47) * (teleAmt - 0.45) * 0.06 : 0;

    for (const obj of this.each(st, 'body')) {
      const r = st.rest.get(obj);
      const sq = squash * 0.055;
      // volume-preserving-ish: what it loses in height it gains in width
      obj.scale.set(
        r.s.x * (1 - sq * 1.1 + breathe * 0.012 + teleAmt * 0.02),
        r.s.y * (1 + sq * 1.6 - breathe * 0.008 - teleAmt * 0.05),
        r.s.z * (1 - sq * 1.1 + breathe * 0.012 + teleAmt * 0.02)
      );
      _e.set(
        st.lean.x + st.recoil.x * 0.10 - teleAmt * 0.34 + dead * 1.35 + gait * gaitAmp * 0.05 + shiver,
        st.lean.y + st.recoil.y * 0.06 + wob * 0.5,
        st.lean.z + st.recoil.z * 0.09 + wob + dead * 0.35,
        'ZYX'
      );
      obj.quaternion.copy(r.q).multiply(_q.setFromEuler(_e));
    }

    for (const obj of this.each(st, 'head')) {
      const r = st.rest.get(obj);
      _e.set(
        st.recoil.x * 0.42 - teleAmt * 0.28 + Math.sin(t * 2.6) * 0.06 + dead * 0.9 + shiver * 2,
        st.recoil.y * 0.5 + Math.sin(t * 1.3 + r.phase) * 0.12,
        st.recoil.z * 0.4 + Math.sin(t * 2.1 + 0.7) * 0.05 + dead * 0.5,
        'ZYX'
      );
      obj.quaternion.copy(r.q).multiply(_q.setFromEuler(_e));
      const s = 1 + squash * 0.03 + teleAmt * 0.05;
      obj.scale.set(r.s.x * s, r.s.y * (2 - s), r.s.z * s);
    }

    // jaw gapes with the telegraph and hangs open when dead
    for (const obj of this.each(st, 'jaw')) {
      const r = st.rest.get(obj);
      const open = teleAmt * 0.55 + dead * 0.4 + Math.max(0, Math.sin(t * 1.9)) * 0.06;
      _e.set(-open, 0, 0, 'ZYX');
      obj.quaternion.copy(r.q).multiply(_q.setFromEuler(_e));
    }

    for (const obj of this.each(st, 'eye')) {
      const r = st.rest.get(obj);
      // pupils pop wide on the windup, squeeze shut on death
      const s = 1 + teleAmt * 0.35 - dead * 0.85 + squash * 0.04;
      obj.scale.set(r.s.x * s, r.s.y * Math.max(0.05, s), r.s.z * s);
    }

    for (const obj of this.each(st, 'arm')) {
      const r = st.rest.get(obj);
      const ph = st.stride * 6.0 + (r.side > 0 ? Math.PI : 0) + r.phase * 0.3;
      _e.set(
        -teleAmt * 0.95 + Math.sin(ph) * gaitAmp * 0.35 + st.recoil.x * 0.3 + dead * 0.7,
        st.recoil.y * 0.25 + Math.sin(t * 1.6 + r.phase) * 0.07,
        r.side * (teleAmt * 0.5 + dead * 0.6) + st.recoil.z * 0.25,
        'ZYX'
      );
      obj.quaternion.copy(r.q).multiply(_q.setFromEuler(_e));
    }

    for (const obj of this.each(st, 'leg')) {
      const r = st.rest.get(obj);
      const ph = st.stride * 6.0 + (r.side > 0 ? Math.PI : 0) + r.phase * 0.5;
      const swing = Math.sin(ph) * gaitAmp * 0.62;
      const lift = Math.max(0, Math.cos(ph)) * gaitAmp * 0.28;
      _e.set(
        swing - squash * 0.06 + dead * -0.8 + teleAmt * 0.25,
        0,
        r.side * (lift * 0.4 + dead * 0.3),
        'ZYX'
      );
      obj.quaternion.copy(r.q).multiply(_q.setFromEuler(_e));
      // legs stretch on the reach and compress on the plant
      const st2 = 1 + Math.cos(ph) * gaitAmp * 0.06;
      obj.scale.set(r.s.x / st2, r.s.y * st2, r.s.z / st2);
    }

    // tails and crests are pure follow-through: they only ever react
    for (const obj of this.each(st, 'tail')) {
      const r = st.rest.get(obj);
      _e.set(
        -st.lean.x * 1.6 - st.recoil.x * 0.5 + Math.sin(t * 2.4 + r.phase) * 0.16 + dead * 0.4,
        -st.lean.y * 1.8 + Math.sin(t * 1.7 + r.phase) * 0.28 + gait * gaitAmp * 0.22,
        -st.lean.z * 1.4 + Math.sin(t * 2.9 + r.phase) * 0.12,
        'ZYX'
      );
      obj.quaternion.copy(r.q).multiply(_q.setFromEuler(_e));
    }

    for (const obj of this.each(st, 'crest')) {
      const r = st.rest.get(obj);
      _e.set(
        -st.recoil.x * 0.7 - teleAmt * 0.4 + Math.sin(t * 3.1 + r.phase) * 0.1 + dead * 0.8,
        Math.sin(t * 2.2 + r.phase) * 0.14,
        r.side * teleAmt * 0.3 + Math.sin(t * 3.6 + r.phase) * 0.08,
        'ZYX'
      );
      obj.quaternion.copy(r.q).multiply(_q.setFromEuler(_e));
    }

    for (const obj of this.each(st, 'wing')) {
      const r = st.rest.get(obj);
      const flap = Math.sin(st.stride * 11) * (0.35 + gaitAmp * 0.5) * (1 - dead);
      _e.set(0, 0, r.side * flap, 'ZYX');
      obj.quaternion.copy(r.q).multiply(_q.setFromEuler(_e));
    }
  }

  each(st, role) { return st.groups[role]; }

  /** Drop cached state for monsters the AI has retired. */
  forget(monster) { this.states.delete(monster); }
}
