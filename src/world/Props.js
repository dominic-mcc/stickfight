import * as THREE from 'three';
import { barrelGeo, crateGeo, hayGeo, stickGeo, shardGeo } from './geometry.js';
import { SpacedPoints } from './scatter.js';
import { clamp01 } from './noise.js';
import { EV } from '../core/events.js';

// --- scratch: nothing in this file allocates after init ---------------------
const _m4 = new THREE.Matrix4();
const _q1 = new THREE.Quaternion();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _rel = new THREE.Vector3();
const _vc = new THREE.Vector3();
const _imp = new THREE.Vector3();
const _tan = new THREE.Vector3();
const _pt = new THREE.Vector3();
const _scl = new THREE.Vector3();
const _eul = new THREE.Euler();
const _contacts = new Float32Array(24 * 3);
const UP = new THREE.Vector3(0, 1, 0);

const GRAVITY = -26;          // matches Config.player.gravity: exaggerated, snappy arcs
const RESTITUTION = 0.24;     // barrels thud, they don't bounce like rubber
const BOUNCE_CUTOFF = 0.7;    // below this approach speed a contact is "resting"
const FRICTION = 0.66;
const SLEEP_V = 0.2;
const SLEEP_W = 0.5;
const SLEEP_TIME = 0.4;
/**
 * Mass a `damageProp` impulse is calibrated against. Combat thinks in knockback
 * metres-per-second (Config.combat.knockback), not in newton-seconds, so an
 * incoming impulse is treated as a velocity change scaled by how heavy the prop
 * is relative to this. Physically sloppy, but it means one number in combat
 * produces a sensible result on a stick and on a hay bale, and comedy scales
 * with the swing rather than with a mass table nobody will ever tune.
 */
const KICK_REFERENCE_MASS = 18;
const CONTACT_SLOP = 0.02;    // points this close to the ground join the manifold
const MAX_CONTACTS = 24;      // the largest support cloud any prop type builds

/**
 * Payload vectors are handed to other subsystems through the event bus. A
 * single scratch vector would be aliased by anyone who holds onto it for a
 * frame, so requests cycle through a small ring instead — still zero
 * allocation, but a listener reading it next frame still sees its own value.
 */
class VecRing {
  constructor(n) {
    this.items = Array.from({ length: n }, () => new THREE.Vector3());
    this.i = 0;
  }
  next(x, y, z) {
    const v = this.items[this.i];
    this.i = (this.i + 1) % this.items.length;
    return v.set(x, y, z);
  }
  copy(src) { return this.next(src.x, src.y, src.z); }
}

/**
 * Support point clouds. Resting orientation falls out of the geometry rather
 * than being authored: a barrel knocked over finds its side because the belly
 * ring is the lowest thing on it, and it then rolls because the contact point
 * is offset from the centre of mass. No special cases, no "tipped" animation.
 */
function supportCloud(geo, kind) {
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  const pts = [];
  const push = (x, y, z) => pts.push(x, y, z);

  if (kind === 'box') {
    for (const x of [bb.min.x, bb.max.x]) {
      for (const y of [bb.min.y, bb.max.y]) {
        for (const z of [bb.min.z, bb.max.z]) push(x, y, z);
      }
    }
  } else if (kind === 'cylY') {
    const r = (bb.max.x - bb.min.x) * 0.5;
    const cy = (bb.max.y + bb.min.y) * 0.5;
    for (const [y, rr] of [[bb.min.y, r * 0.78], [cy, r], [bb.max.y, r * 0.78]]) {
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        push(Math.cos(a) * rr, y, Math.sin(a) * rr);
      }
    }
  } else if (kind === 'cylX') {
    const r = (bb.max.y - bb.min.y) * 0.5;
    const cy = (bb.max.y + bb.min.y) * 0.5;
    for (const x of [bb.min.x, 0, bb.max.x]) {
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        push(x, cy + Math.sin(a) * r, Math.cos(a) * r);
      }
    }
  } else { // rod
    const r = (bb.max.x - bb.min.x) * 0.5;
    for (const y of [bb.min.y, (bb.max.y + bb.min.y) * 0.5, bb.max.y]) {
      push(r, y, 0); push(-r, y, 0); push(0, y, r); push(0, y, -r);
    }
  }
  return new Float32Array(pts);
}

const TYPES = {
  barrel: { count: 12, variants: 2, geo: barrelGeo, cloud: 'cylY', mass: 44, hp: 52, radius: 0.42, solid: true, breakable: true, sound: 'prop_barrel' },
  crate: { count: 14, variants: 2, geo: crateGeo, cloud: 'box', mass: 36, hp: 40, radius: 0.44, solid: true, breakable: true, sound: 'prop_crate' },
  hay: { count: 7, variants: 2, geo: hayGeo, cloud: 'cylX', mass: 50, hp: 46, radius: 0.52, solid: true, breakable: true, sound: 'prop_hay' },
  stick: { count: 32, variants: 3, geo: stickGeo, cloud: 'rod', mass: 0.7, hp: 999, radius: 0.14, solid: false, breakable: false, sound: 'prop_stick' },
};

/**
 * Everything in the arena that can be knocked over, rolled, or reduced to
 * splinters.
 *
 * Props are instanced — one draw call per geometry variant — but simulated
 * individually. The instance matrix is only rewritten for props that are
 * actually moving, so a still arena costs nothing per frame.
 */
export class Props {
  constructor({ terrain, rng, radius, events }) {
    this.terrain = terrain;
    this.rng = rng;
    this.radius = radius;
    this.events = events;
    this.group = new THREE.Group();
    this.group.name = 'arenaProps';

    this.list = [];            // every prop, in creation order
    this.byId = new Map();
    this.awake = [];           // props currently simulating
    this.sets = [];
    this.occluders = [];
    this.disposables = [];
    this.ring = new VecRing(8);
    this.debris = null;
  }

  build({ makeMat, woodTex, staticColliders = [] }) {
    const rng = this.rng;
    // Warm rim: every prop in the arena is wood or straw, and a cyan Fresnel on
    // a barrel in a sunlit pit reads as a rendering artefact rather than as
    // separation. The strength stays up — props still have to pop off the dirt.
    const mat = makeMat({
      color: '#ffffff', roughness: 0.86, metalness: 0.0,
      rim: 0.6, rimColor: '#ffd9a2', band: 0.28,
    });
    mat.vertexColors = true;
    if (woodTex) mat.map = woodTex;
    mat.needsUpdate = true;
    this.material = mat;
    this.disposables.push(mat);

    // Keep props off the boundary furniture and out of the middle.
    const spacing = new SpacedPoints(1.05, this.radius + 2);
    for (const c of staticColliders) spacing.add(c.x, c.z);

    const plan = this.#plan(spacing);

    for (const [type, entries] of Object.entries(plan)) {
      const def = TYPES[type];
      const perVariant = Array.from({ length: def.variants }, () => []);
      for (let i = 0; i < entries.length; i++) {
        perVariant[i % def.variants].push(entries[i]);
      }
      for (let v = 0; v < def.variants; v++) {
        if (!perVariant[v].length) continue;
        const geo = def.geo(rng);
        this.disposables.push(geo);
        const cloud = supportCloud(geo, def.cloud);
        // Radius of gyration from the real extents. Deriving inertia from the
        // collision radius instead is badly wrong for anything long and thin:
        // a 70cm stick with a 14cm collision radius comes out 25x too easy to
        // spin, and the contact solver turns it into a propeller.
        const bb = geo.boundingBox;
        const ex = bb.max.x - bb.min.x, ey = bb.max.y - bb.min.y, ez = bb.max.z - bb.min.z;
        const rg2 = Math.max(0.004, (ex * ex + ey * ey + ez * ez) / 12);
        const mesh = new THREE.InstancedMesh(geo, mat, perVariant[v].length);
        if (def.breakable) {
          // Per-instance tint. Seeded to the undamaged colour so crates stand
          // out from the un-breakable furniture from the first frame.
          const col = new Float32Array(perVariant[v].length * 3);
          for (let k = 0; k < perVariant[v].length; k++) {
            col[k * 3] = 1.18; col[k * 3 + 1] = 1.10; col[k * 3 + 2] = 0.94;
          }
          mesh.instanceColor = new THREE.InstancedBufferAttribute(col, 3);
          mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
        }
        mesh.name = `prop_${type}_${v}`;
        // Sticks and shards are debris-scale; per ARCHITECTURE they don't cast.
        mesh.castShadow = type !== 'stick';
        mesh.receiveShadow = true;
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        mesh.frustumCulled = false;
        const set = { mesh, dirty: false, props: [] };
        this.sets.push(set);
        this.group.add(mesh);

        for (let i = 0; i < perVariant[v].length; i++) {
          const e = perVariant[v][i];
          const p = this.#makeProp(type, def, set, i, cloud, rg2, e);
          set.props.push(p);
          this.list.push(p);
          this.byId.set(p.id, p);
        }
      }
    }

    this.#buildDebris(mat);
    return this.group;
  }

  #makeProp(type, def, set, index, cloud, rg2, e) {
    const rng = this.rng;
    const s = e.scale ?? 1;
    const mass = def.mass * s * s * s;
    const inertia = mass * rg2 * s * s;
    const p = {
      id: `${type}${this.list.length}`,
      type,
      set,
      index,
      cloud,
      pos: new THREE.Vector3(e.x, this.terrain.heightAt(e.x, e.z), e.z),
      quat: new THREE.Quaternion(),
      scale: s,
      vel: new THREE.Vector3(),
      angVel: new THREE.Vector3(),
      radius: def.radius * s,
      mass,
      invMass: 1 / mass,
      // Scaled 0.8 below a true solid body: props should spin a little more
      // freely than physics wants, because tumbling is the joke.
      invI: 1 / (0.8 * inertia),
      rg2: rg2 * s * s,
      // Velocity-domain response to an external hit (see KICK_REFERENCE_MASS).
      kick: Math.min(2.2, Math.max(0.3, KICK_REFERENCE_MASS / mass)),
      hp: def.hp,
      maxHp: def.hp,
      solid: def.solid,
      breakable: def.breakable,
      sound: def.sound,
      awake: false,
      broken: false,
      fade: 1,
      fadeT: 0,
      restT: 0,
      awakeT: 0,
      hitCooldown: 0,
      grounded: true,
    };
    p.quat.setFromEuler(e.euler ?? new THREE.Euler(0, rng.range(0, 6.28), 0));
    this.#settle(p);
    this.#writeMatrix(p);
    set.dirty = true;
    if (def.solid) this.occluders.push({ x: p.pos.x, z: p.pos.z, r: p.radius * 3.2, s: 0.45 });
    return p;
  }

  /**
   * Where the set dressing goes.
   *
   * Clustered, never uniform: barrels stacked by a wall, a crate someone left
   * out, hay against the bank. Uniform scatter is the thing that makes a
   * hand-made arena look generated, and the middle stays clear because that's
   * where the game happens.
   */
  /**
   * Paints damage onto breakable props via `instanceColor`.
   *
   * This started as a crack texture injected through onBeforeCompile. It was
   * abandoned: the render subsystem already chains its own patch onto these
   * materials, and String.replace on a shader chunk fails SILENTLY when an
   * earlier patch has consumed the anchor — the varying stays at zero and the
   * effect disappears with no error to find. instanceColor is three's own
   * per-instance tint, needs no shader surgery, and cannot be broken by another
   * subsystem's patch.
   *
   * The ramp does two jobs at once:
   *  - an UNDAMAGED crate is tinted brighter and warmer than the barrels around
   *    it, so "this one is breakable" reads before you ever hit it;
   *  - damage drives it dark, then hot orange, so "one more hit" reads across
   *    the arena.
   */
  #syncDamage(p) {
    const attr = p.set?.mesh?.instanceColor;
    if (!attr) return;
    const d = p.maxHp > 0 ? 1 - Math.max(0, p.hp) / p.maxHp : 0;
    let r, g, b;
    if (d < 0.55) {
      // fresh -> battered
      const k = d / 0.55;
      r = 1.18 + (0.72 - 1.18) * k;
      g = 1.10 + (0.60 - 1.10) * k;
      b = 0.94 + (0.52 - 0.94) * k;
    } else {
      // battered -> critical: heats up rather than just getting darker, because
      // a crate that is merely dark reads as shadow, not as damage.
      const k = (d - 0.55) / 0.45;
      r = 0.72 + (1.75 - 0.72) * k;
      g = 0.60 + (0.66 - 0.60) * k;
      b = 0.52 + (0.24 - 0.52) * k;
    }
    attr.setXYZ(p.index, r, g, b);
    attr.needsUpdate = true;
  }

  #plan(spacing) {
    const rng = this.rng;
    const R = this.radius;
    const out = { barrel: [], crate: [], hay: [], stick: [] };
    const MIN_R = 5.4;                            // keep the medallion clear
    const MAX_R = R - 1.9;

    const themes = [
      ['barrel', 'barrel', 'crate'],
      ['crate', 'crate', 'crate', 'barrel'],
      ['hay', 'hay', 'stick'],
      ['barrel', 'crate', 'hay'],
      ['crate', 'barrel', 'barrel'],
      ['hay', 'crate', 'stick', 'stick'],
    ];

    // Cluster centres pushed toward the wall so the fighting floor stays open.
    for (let c = 0; c < themes.length; c++) {
      const a = (c / themes.length) * Math.PI * 2 + rng.range(-0.4, 0.4);
      // Spread the clusters across more of the radius. Every cluster at the
      // same distance turns the set dressing into a necklace round the wall and
      // the floor gets no mid-ground at all.
      const cr = rng.range(R * 0.46, R * 0.88);
      const cx = Math.cos(a) * cr, cz = Math.sin(a) * cr;
      for (const type of themes[c]) {
        const placed = spacing.tryPlace((k) => {
          // Gaussian around the cluster centre: tight at first, widening with
          // each rejection so a crowded corner still finds room.
          const spread = 0.9 + k * 0.16;
          const x = cx + rng.gaussian(0, spread);
          const z = cz + rng.gaussian(0, spread);
          const r = Math.hypot(x, z);
          if (r < MIN_R || r > MAX_R) return null;
          return { x, z };
        }, 14, 1.15);
        if (placed) out[type].push(this.#entry(type, placed.x, placed.z, rng));
      }
    }

    // Loners, so the clusters don't read as the only rule in play.
    const loners = ['barrel', 'crate', 'hay', 'crate', 'barrel', 'crate'];
    for (const type of loners) {
      const placed = spacing.tryPlace(() => {
        const a = rng.range(0, Math.PI * 2);
        const r = rng.range(MIN_R + 1.5, MAX_R);
        return { x: Math.cos(a) * r, z: Math.sin(a) * r };
      }, 20, 1.6);
      if (placed) out[type].push(this.#entry(type, placed.x, placed.z, rng));
    }

    // Top each type up to its target count wherever there's room left.
    for (const type of ['barrel', 'crate', 'hay']) {
      while (out[type].length < TYPES[type].count) {
        const placed = spacing.tryPlace(() => {
          const a = rng.range(0, Math.PI * 2);
          const r = rng.range(MIN_R, MAX_R);
          return { x: Math.cos(a) * r, z: Math.sin(a) * r };
        }, 24, 1.25);
        if (!placed) break;
        out[type].push(this.#entry(type, placed.x, placed.z, rng));
      }
    }

    // The sticks. There are far too many of them, and every one is broken;
    // they collect where the fighting is, which is the joke.
    const sticks = TYPES.stick.count;
    for (let i = 0; i < sticks; i++) {
      const a = rng.range(0, Math.PI * 2);
      const r = Math.abs(rng.gaussian(0, R * 0.34)) + 1.2;
      if (r > MAX_R) continue;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      out.stick.push(this.#entry('stick', x, z, rng));
    }
    return out;
  }

  #entry(type, x, z, rng) {
    const e = { x, z, scale: 1 };
    if (type === 'stick') {
      // Lying flat, half of them part-buried, all of them snapped.
      e.euler = new THREE.Euler(Math.PI * 0.5 + rng.range(-0.06, 0.06), rng.range(0, 6.28), rng.range(-0.2, 0.2), 'YXZ');
      e.scale = rng.range(0.8, 1.25);
    } else {
      e.scale = rng.range(0.88, 1.12);
      // A fifth of the barrels and crates were already knocked over long before
      // you got here. Static props that all stand perfectly upright read as a
      // catalogue; a few on their side read as a place things happen.
      if (rng.chance(0.2)) {
        e.euler = new THREE.Euler(rng.range(1.3, 1.85) * rng.sign(), rng.range(0, 6.28), rng.range(-0.3, 0.3), 'YXZ');
      } else {
        e.euler = new THREE.Euler(rng.range(-0.03, 0.03), rng.range(0, 6.28), rng.range(-0.03, 0.03));
      }
    }
    return e;
  }

  #buildDebris(mat) {
    const geo = shardGeo();
    this.disposables.push(geo);
    const CAP = 72;
    const mesh = new THREE.InstancedMesh(geo, mat, CAP);
    mesh.name = 'propDebris';
    mesh.castShadow = false;      // sub-0.3m debris doesn't earn a shadow map slot
    mesh.receiveShadow = true;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;

    const items = [];
    for (let i = 0; i < CAP; i++) {
      items.push({
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        quat: new THREE.Quaternion(),
        angVel: new THREE.Vector3(),
        life: 0, maxLife: 1, scale: 1, active: false,
      });
      _m4.makeScale(0, 0, 0);
      mesh.setMatrixAt(i, _m4);
    }
    mesh.instanceMatrix.needsUpdate = true;
    this.group.add(mesh);
    this.debris = { mesh, items, next: 0, dirty: false, live: 0 };
  }

  // -------------------------------------------------------------------------
  // Simulation
  // -------------------------------------------------------------------------

  /** Lower a prop until its lowest support point exactly touches the ground. */
  #settle(p) {
    let lowest = Infinity;
    const c = p.cloud;
    for (let i = 0; i < c.length; i += 3) {
      _v1.set(c[i] * p.scale, c[i + 1] * p.scale, c[i + 2] * p.scale).applyQuaternion(p.quat);
      const y = _v1.y + p.pos.y;
      const gh = this.terrain.heightAt(p.pos.x + _v1.x, p.pos.z + _v1.z);
      const d = y - gh;
      if (d < lowest) lowest = d;
    }
    if (Number.isFinite(lowest)) p.pos.y -= lowest;
  }

  #writeMatrix(p) {
    _scl.setScalar(p.scale * p.fade);
    _m4.compose(p.pos, p.quat, _scl);
    p.set.mesh.setMatrixAt(p.index, _m4);
  }

  wake(p) {
    if (p.awake || p.broken) return;
    p.awake = true;
    p.restT = 0;
    p.awakeT = 0;
    this.awake.push(p);
  }

  /**
   * Contact impulse at a world point. Standard sequential-impulse pair —
   * normal then Coulomb friction — with the tangential impulse also feeding
   * angular velocity, which is what makes a knocked barrel roll instead of
   * skating.
   */
  #contactImpulse(p, point, normal, share = 1) {
    _rel.subVectors(point, p.pos);
    _vc.copy(p.angVel).cross(_rel).add(p.vel);
    const vn = _vc.dot(normal);
    if (vn >= 0) return 0;

    _v2.copy(_rel).cross(normal);
    const denom = p.invMass + p.invI * _v2.lengthSq();
    // Restitution only for real impacts. Bouncing a resting object off its own
    // gravity every step is what makes props hum in place and never sleep.
    const e = vn < -BOUNCE_CUTOFF ? RESTITUTION : 0;
    const jn = (-(1 + e) * vn) / denom * share;

    _imp.copy(normal).multiplyScalar(jn);
    p.vel.addScaledVector(_imp, p.invMass);
    _v2.copy(_rel).cross(_imp).multiplyScalar(p.invI);
    p.angVel.add(_v2);

    // friction
    _tan.copy(_vc).addScaledVector(normal, -_vc.dot(normal));
    const tv = _tan.length();
    if (tv > 1e-4) {
      _tan.multiplyScalar(-1 / tv);
      _v3.copy(_rel).cross(_tan);
      const denomT = p.invMass + p.invI * _v3.lengthSq();
      const jt = Math.min(tv / denomT, FRICTION * jn);
      _imp.copy(_tan).multiplyScalar(jt);
      p.vel.addScaledVector(_imp, p.invMass);
      _v3.copy(_rel).cross(_imp).multiplyScalar(p.invI);
      p.angVel.add(_v3);
    }
    return -vn;
  }

  fixedUpdate(fdt) {
    const limit = this.radius - 0.55;
    for (let i = this.awake.length - 1; i >= 0; i--) {
      const p = this.awake[i];
      if (p.hitCooldown > 0) p.hitCooldown -= fdt;
      p.awakeT += fdt;

      p.vel.y += GRAVITY * fdt;
      p.vel.multiplyScalar(Math.max(0, 1 - 0.35 * fdt));
      p.angVel.multiplyScalar(Math.max(0, 1 - 0.45 * fdt));
      p.pos.addScaledVector(p.vel, fdt);

      const w = p.angVel.length();
      if (w > 1e-5) {
        _v1.copy(p.angVel).multiplyScalar(1 / w);
        _q1.setFromAxisAngle(_v1, w * fdt);
        p.quat.premultiply(_q1).normalize();
      }

      // The wall stops props too, or a good hit posts them into the scenery.
      const rr = Math.hypot(p.pos.x, p.pos.z);
      const lim = limit - p.radius;
      if (rr > lim && rr > 1e-4) {
        const nx = p.pos.x / rr, nz = p.pos.z / rr;
        p.pos.x = nx * lim;
        p.pos.z = nz * lim;
        const vdot = p.vel.x * nx + p.vel.z * nz;
        if (vdot > 0) {
          p.vel.x -= nx * vdot * 1.35;
          p.vel.z -= nz * vdot * 1.35;
          p.angVel.x += nz * vdot * 0.8;
          p.angVel.z -= nx * vdot * 0.8;
        }
      }

      // --- ground contact ----------------------------------------------------
      // Build the whole manifold first, then solve every point in it with a
      // shared impulse. Resolving one point at a time (deepest first) looks
      // reasonable and is badly wrong: each pass lifts the body by its own
      // penetration so a box on four corners floats away from the floor, and
      // the torque from a single off-centre contact never gets cancelled by its
      // opposite number, so resting props rock forever and never sleep.
      const c = p.cloud;
      let n = 0;
      let maxPen = -Infinity;
      for (let k = 0; k < c.length; k += 3) {
        _v1.set(c[k] * p.scale, c[k + 1] * p.scale, c[k + 2] * p.scale).applyQuaternion(p.quat);
        const wx = p.pos.x + _v1.x, wy = p.pos.y + _v1.y, wz = p.pos.z + _v1.z;
        const pen = this.terrain.heightAt(wx, wz) - wy;
        if (pen > maxPen) maxPen = pen;
        // Slop band: points just above the surface still count as contacts, so
        // a body resting flat gets its full symmetric manifold rather than
        // flickering between one corner and the next.
        if (pen > -CONTACT_SLOP && n < MAX_CONTACTS) {
          _contacts[n * 3] = wx;
          _contacts[n * 3 + 1] = wy;
          _contacts[n * 3 + 2] = wz;
          n++;
        }
      }

      const grounded = n > 0;
      let maxImpact = 0;
      if (grounded) {
        if (maxPen > 0) {
          p.pos.y += maxPen;
          for (let k = 0; k < n; k++) _contacts[k * 3 + 1] += maxPen;
        }
        // Sequential impulses, four sweeps. Each contact fully cancels the
        // velocity at its own point and the next one re-reads the updated
        // state, so opposing torques settle out across the manifold. Splitting
        // the impulse n ways instead converges far too slowly — most of a
        // single contact's impulse is absorbed by the angular term, and a body
        // resting on six points keeps a third of its approach velocity every
        // step and creeps across the arena forever.
        const share = 1;
        for (let iter = 0; iter < 4; iter++) {
          for (let k = 0; k < n; k++) {
            _pt.set(_contacts[k * 3], _contacts[k * 3 + 1], _contacts[k * 3 + 2]);
            const impact = this.#contactImpulse(p, _pt, UP, share);
            if (impact > maxImpact) maxImpact = impact;
          }
        }

        // Contact damping. Without it a box on a slope creeps forever, and a
        // rolling barrel never quite stops.
        p.angVel.multiplyScalar(0.94);
        p.vel.x *= 0.982;
        p.vel.z *= 0.982;

        // Settling ramp. An iterative contact solver always leaves a little
        // residual buzz in thin objects — a stick lying flat has a 3cm lever
        // arm and rocks about its own axis below the sleep threshold forever.
        // Any tumble worth watching is over inside 1.6s, so past that point
        // whatever is left gets bled off rather than twitching on screen.
        if (p.awakeT > 1.6) {
          p.vel.multiplyScalar(0.9);
          p.angVel.multiplyScalar(0.85);
        }

        if (maxImpact > 1.4 && p.hitCooldown <= 0) {
          p.hitCooldown = 0.12;
          this.events?.emit(EV.SOUND, {
            id: p.sound,
            position: this.ring.copy(p.pos),
            pitch: 0.85 + Math.min(0.5, maxImpact * 0.06),
            gain: clamp01(maxImpact * 0.14),
          });
          if (maxImpact > 3.2) {
            this.events?.emit(EV.IMPACT, {
              point: this.ring.next(p.pos.x, p.pos.y + 0.05, p.pos.z),
              normal: this.ring.next(0, 1, 0),
              kind: 'dust',
              scale: clamp01(maxImpact * 0.12),
            });
          }
        }
      }

      if (p.fadeT > 0) {
        p.fadeT -= fdt;
        // Shrink out with an ease rather than vanishing — nothing pops.
        p.fade = clamp01(p.fadeT / 0.3);
        p.fade *= p.fade;
        if (p.fadeT <= 0) { p.fade = 0; p.solid = false; }
      }

      this.#writeMatrix(p);
      p.set.dirty = true;

      const still = grounded
        && p.vel.lengthSq() < SLEEP_V * SLEEP_V
        && p.angVel.lengthSq() < SLEEP_W * SLEEP_W
        && p.fadeT <= 0;
      p.restT = still ? p.restT + fdt : 0;
      if (p.restT > SLEEP_TIME) {
        this.#settle(p);
        p.vel.set(0, 0, 0);
        p.angVel.set(0, 0, 0);
        p.awake = false;
        this.#writeMatrix(p);
        this.awake.splice(i, 1);
      }
    }

    this.#stepDebris(fdt);
  }

  #stepDebris(fdt) {
    const d = this.debris;
    if (!d || d.live === 0) return;
    for (let i = 0; i < d.items.length; i++) {
      const it = d.items[i];
      if (!it.active) continue;
      it.life -= fdt;
      if (it.life <= 0) {
        it.active = false;
        d.live--;
        _m4.makeScale(0, 0, 0);
        d.mesh.setMatrixAt(i, _m4);
        d.dirty = true;
        continue;
      }
      it.vel.y += GRAVITY * fdt;
      it.vel.multiplyScalar(Math.max(0, 1 - 0.9 * fdt));
      it.pos.addScaledVector(it.vel, fdt);

      const gh = this.terrain.heightAt(it.pos.x, it.pos.z) + 0.022;
      if (it.pos.y < gh) {
        it.pos.y = gh;
        if (it.vel.y < 0) it.vel.y *= -0.32;
        it.vel.x *= 0.72;
        it.vel.z *= 0.72;
        it.angVel.multiplyScalar(0.7);
      }
      const w = it.angVel.length();
      if (w > 1e-4) {
        _v1.copy(it.angVel).multiplyScalar(1 / w);
        _q1.setFromAxisAngle(_v1, w * fdt);
        it.quat.premultiply(_q1).normalize();
      }
      // Sink and shrink away over the last third of life.
      const t = it.life / it.maxLife;
      const s = it.scale * clamp01(t * 3);
      _scl.setScalar(s);
      _m4.compose(it.pos, it.quat, _scl);
      d.mesh.setMatrixAt(i, _m4);
      d.dirty = true;
    }
  }

  spawnDebris(x, y, z, count, power) {
    const d = this.debris;
    if (!d) return;
    const rng = this.rng;
    for (let n = 0; n < count; n++) {
      const it = d.items[d.next];
      if (!it.active) d.live++;
      d.next = (d.next + 1) % d.items.length;
      it.active = true;
      it.pos.set(x + rng.range(-0.2, 0.2), y + rng.range(0, 0.35), z + rng.range(-0.2, 0.2));
      const a = rng.range(0, Math.PI * 2);
      const up = rng.range(0.4, 1.0);
      const sp = power * rng.range(0.5, 1.3);
      it.vel.set(Math.cos(a) * sp, up * sp * 1.15 + 1.5, Math.sin(a) * sp);
      it.angVel.set(rng.range(-14, 14), rng.range(-14, 14), rng.range(-14, 14));
      _eul.set(rng.range(0, 6.28), rng.range(0, 6.28), rng.range(0, 6.28));
      it.quat.setFromEuler(_eul);
      it.scale = rng.range(0.7, 1.5);
      it.maxLife = rng.range(2.2, 3.4);
      it.life = it.maxLife;
    }
    d.dirty = true;
  }

  /**
   * Hit a prop. `impulse` is a world-space Vector3-like (or a scalar, treated
   * as a shove away from the arena centre). `point` is where it was struck —
   * supplying it is what turns a shove into a topple, because the lever arm
   * from the centre of mass is where all the torque comes from.
   */
  damage(id, impulse, point) {
    const p = typeof id === 'object' && id?.pos ? id
      : typeof id === 'number' ? this.list[id]
        : this.byId.get(id);
    if (!p || p.broken) return null;

    let ix, iy, iz;
    if (typeof impulse === 'number') {
      const l = Math.hypot(p.pos.x, p.pos.z) || 1;
      ix = (p.pos.x / l) * impulse;
      iy = impulse * 0.25;
      iz = (p.pos.z / l) * impulse;
    } else {
      ix = impulse?.x ?? 0;
      iy = impulse?.y ?? 0;
      iz = impulse?.z ?? 0;
    }
    const mag = Math.hypot(ix, iy, iz);
    if (mag < 0.01) return p;

    this.wake(p);

    // Strike above the centre of mass by default: a hit at hip height on a
    // barrel should send it over, not slide it across the dirt.
    if (point) {
      _pt.copy(point);
    } else {
      _pt.set(p.pos.x - (ix / mag) * p.radius * 0.8, p.pos.y + p.radius * 1.15, p.pos.z - (iz / mag) * p.radius * 0.8);
    }

    _imp.set(ix, iy + mag * 0.16, iz);      // slight upward bias: things pop, they don't slide
    p.vel.addScaledVector(_imp, p.kick);
    _rel.subVectors(_pt, p.pos);
    // Torque from the lever arm, normalised by size so a small crate and a big
    // bale both spin about as fast rather than the small one exploding.
    _v2.copy(_rel).cross(_imp).multiplyScalar(p.kick * 0.5 / p.rg2);
    // Cap the spin: past ~2 turns a second a prop is a blur, and blurs aren't funny.
    if (_v2.lengthSq() > 169) _v2.setLength(13);
    p.angVel.add(_v2);

    p.hp -= mag * 1.8;
    if (p.breakable) this.#syncDamage(p);
    this.events?.emit(EV.SOUND, {
      id: p.sound,
      position: this.ring.copy(p.pos),
      pitch: 0.95 + this.rng.range(-0.12, 0.12),
      gain: clamp01(0.3 + mag * 0.05),
    });

    if (p.hp <= 0 && p.breakable) this.#break(p, mag);
    return p;
  }

  #break(p, power) {
    p.broken = true;
    p.fadeT = 0.3;
    p.hp = 0;
    this.spawnDebris(p.pos.x, p.pos.y + 0.3 * p.scale, p.pos.z, 9, Math.min(7, 2.2 + power * 0.35));
    this.events?.emit(EV.BURST, {
      position: this.ring.next(p.pos.x, p.pos.y + 0.35, p.pos.z),
      count: 18,
      kind: 'splinter',
    });
    this.events?.emit(EV.IMPACT, {
      point: this.ring.next(p.pos.x, p.pos.y + 0.35, p.pos.z),
      normal: this.ring.next(0, 1, 0),
      kind: 'wood',
      scale: 1.35,
      color: '#c08a4e',
    });
    this.events?.emit(EV.SOUND, { id: 'prop_break', position: this.ring.copy(p.pos), gain: 0.9 });
    this.events?.emit(EV.SHAKE, { amplitude: 0.13, duration: 0.22, frequency: 26 });
    // Announce it so pickups can decide whether something drops out of the wreck.
    this.events?.emit(EV.PROP_BROKEN, {
      type: p.type,
      position: this.ring.next(p.pos.x, p.pos.y + 0.35, p.pos.z),
      power,
    });
  }

  /** Push instance matrices to the GPU. Called once per frame, not per prop. */
  flush() {
    for (let i = 0; i < this.sets.length; i++) {
      const s = this.sets[i];
      if (!s.dirty) continue;
      s.mesh.instanceMatrix.needsUpdate = true;
      s.dirty = false;
    }
    if (this.debris?.dirty) {
      this.debris.mesh.instanceMatrix.needsUpdate = true;
      this.debris.dirty = false;
    }
  }

  dispose() {
    for (const d of this.disposables) d.dispose?.();
    this.group.traverse((o) => { if (o.isInstancedMesh) o.dispose(); });
    this.group.removeFromParent();
  }
}
