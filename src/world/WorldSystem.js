import * as THREE from 'three';
import { EV } from '../core/events.js';
import { Terrain } from './Terrain.js';
import { Boundary } from './Boundary.js';
import { Backdrop } from './Backdrop.js';
import { Props } from './Props.js';
import { Foliage } from './Foliage.js';
import { Monument } from './Monument.js';
import { createWindUniforms } from './wind.js';
import {
  makeGroundTextures, makeWoodTexture, makeStoneTexture,
  makeBannerTexture, makeFlameTexture, makeSkyTexture, makePavingTextures,
} from './textures.js';

const _out = new THREE.Vector3();
const _imp = new THREE.Vector3();
const _n = new THREE.Vector3();

const QUALITY = { low: 0.5, medium: 0.75, high: 1, auto: 1 };

/**
 * The arena.
 *
 * Owns everything you can see that isn't a character: the ground you stand on,
 * the ring that keeps you in it, the junk you knock over, the grass, and the
 * country behind it all. Generated entirely in code from `ctx.rng`, so it's the
 * same arena every run and none of it ships as a download.
 *
 * The public surface other subsystems use:
 *   arenaRadius            metres
 *   props                  live array of prop state
 *   spawnPoints            Vector3 ring for monster spawning
 *   groundHeight(x, z)     terrain elevation
 *   groundNormal(x, z, out)
 *   collide(pos, radius)   corrected position (a shared scratch vector)
 *   damageProp(id, impulse, point)
 */
export class WorldSystem {
  static name = 'world';

  constructor() {
    this.arenaRadius = 21;
    this.props = [];
    this.spawnPoints = [];
    this.textures = [];
    this.time = 0;
    this.ready = false;
  }

  async init(ctx) {
    this.ctx = ctx;
    const rng = ctx.rng;
    const cfg = ctx.config;
    this.arenaRadius = cfg?.arena?.radius ?? 21;
    // Props stop at the wall; the collision circle sits inside the stone faces.
    this.wallLimit = this.arenaRadius - 0.55;
    this.quality = QUALITY[cfg?.render?.quality] ?? 1;

    const aniso = Math.min(4, ctx.renderer?.capabilities?.getMaxAnisotropy?.() ?? 4);
    const texSize = this.quality < 0.6 ? 256 : 512;

    // The shared stylized material system owns the look; falling back to a raw
    // standard material only if rendering genuinely isn't up yet, so the world
    // still boots (grey, but present) rather than taking the game down with it.
    const render = ctx.get('render');
    const makeMat = (params) => {
      const m = render?.makeMaterial?.(params);
      if (m) return m;
      return new THREE.MeshStandardMaterial({
        color: new THREE.Color(params.color ?? '#ffffff'),
        roughness: params.roughness ?? 0.85,
        metalness: params.metalness ?? 0,
      });
    };

    // --- textures ----------------------------------------------------------
    const ground = makeGroundTextures(texSize, 1201, aniso);
    const woodTex = makeWoodTexture(texSize >> 1, 3307, aniso);
    const stoneTex = makeStoneTexture(texSize >> 1, 5501, aniso);
    const bannerTex = makeBannerTexture(77, aniso);
    const flameTex = makeFlameTexture();
    // The paving map is the one texture in the arena that is authored for a
    // single object rather than tiled, so it wants real resolution: a dressed
    // joint is four centimetres and it has to survive the camera standing on
    // top of it. 768px over 6.6m is ~4 texels across a joint.
    const paveSize = this.quality < 0.6 ? 384 : this.quality < 0.9 ? 512 : 768;
    // The renderer owns the sky and paints it into the scene's environment map.
    // Ours is a fallback only, so it is built lazily — painting a 1024x512 dome
    // texture that is thrown away costs real milliseconds on the loading screen.
    const skyTex = (ctx.scene.background || ctx.scene.environment?.isTexture)
      ? null
      : makeSkyTexture(rng);
    this.textures.push(ground.map, ground.normalMap, woodTex, stoneTex, bannerTex, flameTex, skyTex);

    this.wind = createWindUniforms();

    // --- terrain -----------------------------------------------------------
    this.terrain = new Terrain({ radius: this.arenaRadius, seed: 4141, rng });
    const groundMesh = this.terrain.build(makeMat, ground);
    const paving = makePavingTextures(paveSize, Terrain.MEDALLION_SPAN, aniso);
    this.textures.push(paving.map, paving.normalMap);
    const medallion = this.terrain.buildMedallion(makeMat, rng, paving);

    // --- boundary ----------------------------------------------------------
    this.boundary = new Boundary({
      terrain: this.terrain,
      rng,
      radius: this.arenaRadius,
      wallHeight: cfg?.arena?.wallHeight ?? 4.5,
    });
    const boundaryGroup = this.boundary.build({
      makeMat, stoneTex, woodTex, bannerTex, flameTex,
      windUniforms: this.wind,
      quality: this.quality,
    });
    this.statics = this.boundary.colliders;

    // --- the monument ------------------------------------------------------
    // Built before the props so its footprint is already in `statics` when the
    // scatter runs; a barrel standing on the plinth steps would be the first
    // thing anyone noticed.
    this.monument = new Monument({ terrain: this.terrain, rng });
    const monumentMesh = this.monument.build({ makeMat, stoneTex });
    this.statics.push(...this.monument.colliders);

    // --- props -------------------------------------------------------------
    this.propSystem = new Props({
      terrain: this.terrain,
      rng,
      radius: this.arenaRadius,
      events: ctx.events,
    });
    const propGroup = this.propSystem.build({
      makeMat, woodTex, staticColliders: this.statics,
    });
    this.props = this.propSystem.list;

    // --- foliage -----------------------------------------------------------
    // Grass must not grow through a crate. One combined occupancy test, run at
    // build time only.
    const blockers = [
      ...this.statics.map((c) => ({ x: c.x, z: c.z, r: c.r + 0.35 })),
      ...this.props.map((p) => ({ x: p.pos.x, z: p.pos.z, r: p.radius + 0.25 })),
    ];
    const blocked = (x, z) => {
      for (let i = 0; i < blockers.length; i++) {
        const b = blockers[i];
        const dx = x - b.x, dz = z - b.z;
        if (dx * dx + dz * dz < b.r * b.r) return true;
      }
      return false;
    };
    this.foliage = new Foliage({
      terrain: this.terrain, rng, radius: this.arenaRadius,
      // Tussocks, not blades. At a couple of tufts per square metre a 3-blade
      // tuft is a lone sprout in the dirt; a six-blade clump reads as actual
      // vegetation. Six rather than seven blades bought the 36% more tussocks
      // this number now carries, for the same triangles.
      budget: Math.round(3150 * this.quality),
      // Dead litter fills the bare floor grass is deliberately banned from.
      litter: Math.round(1250 * this.quality),
    });
    const grass = this.foliage.build(makeMat, this.wind, blocked);
    const litter = this.foliage.buildLitter(blocked);

    // --- ground detail -----------------------------------------------------
    // Last of the ground layers, because it needs the prop footprints: a dust
    // drift running under a hay bale would fight the bale's contact shadow.
    const detail = this.terrain.buildDetail(makeMat, rng, ground, blocked);

    // --- backdrop ----------------------------------------------------------
    this.backdrop = new Backdrop({ terrain: this.terrain, rng, radius: this.arenaRadius });
    const backdropGroup = this.backdrop.build({
      makeMat, skyTex, scene: ctx.scene, quality: this.quality,
    });

    // Baked contact shadows go in last: they need every placed object's
    // footprint, and they're what stops props looking like stickers.
    this.terrain.bakeContactShadows([
      ...this.boundary.occluders,
      ...this.monument.occluders,
      ...this.propSystem.occluders,
    ]);

    this.group = new THREE.Group();
    this.group.name = 'world';
    this.group.add(groundMesh, medallion, detail, boundaryGroup, monumentMesh, propGroup, grass, backdropGroup);
    if (litter) this.group.add(litter);
    ctx.scene.add(this.group);

    this.#buildSpawnPoints();
    this.#hookCombat(ctx);
    this.ready = true;
  }

  /**
   * Monster spawn ring. Sitting at 80% of the radius keeps arrivals inside the
   * wall but well clear of the middle, so a wave walks in rather than
   * materialising on top of the player. Any point that lands in a prop walks
   * inward until it's clear.
   */
  #buildSpawnPoints() {
    const n = 12;
    const R = this.arenaRadius;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      let r = R * 0.82;
      for (let attempt = 0; attempt < 8; attempt++) {
        const x = Math.cos(a) * r, z = Math.sin(a) * r;
        if (this.#clearOf(x, z, 0.9)) break;
        r -= 0.85;
      }
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      this.spawnPoints.push(new THREE.Vector3(x, this.terrain.heightAt(x, z), z));
    }
  }

  #clearOf(x, z, radius) {
    for (let i = 0; i < this.statics.length; i++) {
      const c = this.statics[i];
      const dx = x - c.x, dz = z - c.z, rr = c.r + radius;
      if (dx * dx + dz * dz < rr * rr) return false;
    }
    for (let i = 0; i < this.props.length; i++) {
      const p = this.props[i];
      if (!p.solid) continue;
      const dx = x - p.pos.x, dz = z - p.pos.z, rr = p.radius + radius;
      if (dx * dx + dz * dz < rr * rr) return false;
    }
    return true;
  }

  /**
   * Combat doesn't know the arena exists, so the arena listens instead: any
   * strike that lands near a prop shoves it. Swinging a stick at a monster and
   * accidentally launching a barrel is exactly the comedy this game is for.
   */
  #hookCombat(ctx) {
    const events = ctx.events;
    if (!events) return;

    this.unsubs = [
      events.on(EV.HIT, (e) => {
        if (!e?.point) return;
        // A hit that connected with a monster spends most of its energy there;
        // a whiff into the scenery gets the full force.
        const force = (e.heavy ? 14 : 7) * (e.target ? 0.45 : 1);
        this.#shoveNear(e.point, 1.45, force, e.dir);
      }),
      events.on(EV.KILL, (e) => {
        if (!e?.point) return;
        this.#shoveNear(e.point, 2.4, 12, null);
      }),
    ];
  }

  /** Radial (or directed) shove of every prop within `range` of a point. */
  #shoveNear(point, range, force, dir) {
    const list = this.props;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (p.broken) continue;
      const dx = p.pos.x - point.x;
      const dz = p.pos.z - point.z;
      const dy = p.pos.y + 0.4 - point.y;
      const d2 = dx * dx + dz * dz + dy * dy * 0.35;
      if (d2 > range * range) continue;
      const d = Math.sqrt(d2) || 1e-4;
      // Falls off with distance so the prop you actually clipped goes furthest.
      const f = force * (1 - d / range);
      if (dir && (dir.x || dir.z)) {
        _imp.set(dir.x, (dir.y ?? 0) * 0.5 + 0.35, dir.z).normalize().multiplyScalar(f);
      } else {
        _imp.set(dx / d, 0.42, dz / d).multiplyScalar(f);
      }
      this.propSystem.damage(p, _imp, point);
    }
  }

  // -------------------------------------------------------------------------
  // Public queries
  // -------------------------------------------------------------------------

  /** Terrain elevation in metres. Safe to call before init resolves. */
  groundHeight(x, z) {
    return this.terrain ? this.terrain.heightAt(x, z) : 0;
  }

  /** Ground normal into `out` (defaults to a shared scratch vector). */
  groundNormal(x, z, out = _n) {
    return this.terrain ? this.terrain.normalAt(x, z, out) : out.set(0, 1, 0);
  }

  /**
   * Push a sphere out of the world.
   *
   * Returns a **shared scratch vector** — copy it, don't keep it:
   *   `player.pos.copy(world.collide(player.pos, 0.36))`
   *
   * Resolution order is wall, then static furniture, then props, then the wall
   * again: a prop wedged against the stones must never be able to squeeze an
   * entity through the boundary.
   */
  collide(pos, radius = 0.36) {
    const out = _out.copy(pos);
    if (!this.ready) return out;

    this.#clampToWall(out, radius);

    for (let i = 0; i < this.statics.length; i++) {
      const c = this.statics[i];
      const dx = out.x - c.x, dz = out.z - c.z;
      const rr = c.r + radius;
      const d2 = dx * dx + dz * dz;
      if (d2 >= rr * rr) continue;
      const d = Math.sqrt(d2) || 1e-4;
      out.x = c.x + (dx / d) * rr;
      out.z = c.z + (dz / d) * rr;
    }

    const list = this.props;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (!p.solid || p.fade < 0.4) continue;
      const dx = out.x - p.pos.x, dz = out.z - p.pos.z;
      const rr = p.radius + radius;
      const d2 = dx * dx + dz * dz;
      if (d2 >= rr * rr) continue;
      const d = Math.sqrt(d2) || 1e-4;
      const nx = dx / d, nz = dz / d;
      const overlap = rr - d;
      out.x = p.pos.x + nx * rr;
      out.z = p.pos.z + nz * rr;

      // Light props give: walking into a barrel should roll it, not feel like
      // walking into the wall. Heavy ones (hay) just stop you.
      if (p.mass < 34) {
        this.propSystem.wake(p);
        const push = Math.min(overlap * 7, 1.3) * Math.min(1, p.kick);
        p.vel.x -= nx * push;
        p.vel.z -= nz * push;
        p.angVel.x -= nz * push * 1.4;
        p.angVel.z += nx * push * 1.4;
      }
    }

    this.#clampToWall(out, radius);
    return out;
  }

  #clampToWall(v, radius) {
    const lim = this.wallLimit - radius;
    const r = Math.hypot(v.x, v.z);
    if (r > lim && r > 1e-5) {
      const k = lim / r;
      v.x *= k;
      v.z *= k;
    }
  }

  /**
   * Knock a prop about. `id` may be a prop id string, an index, or the prop
   * object itself; `impulse` a Vector3-like or a scalar shove outward.
   * Supplying `point` is what turns a push into a topple.
   */
  damageProp(id, impulse, point) {
    return this.propSystem?.damage(id, impulse, point) ?? null;
  }

  /** Nearest prop to a world position within `maxDist`, or null. */
  propNear(x, z, maxDist = 1.5) {
    let best = null, bestD2 = maxDist * maxDist;
    for (let i = 0; i < this.props.length; i++) {
      const p = this.props[i];
      if (p.broken) continue;
      const dx = p.pos.x - x, dz = p.pos.z - z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) { bestD2 = d2; best = p; }
    }
    return best;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  fixedUpdate(fdt) {
    if (!this.ready) return;
    this.propSystem.fixedUpdate(fdt);
  }

  update(dt, ctx) {
    if (!this.ready) return;
    // Driven by scaled dt on purpose: during hitstop the grass and the torches
    // freeze with everything else, which is what makes a freeze-frame read as
    // one deliberate beat instead of the world carrying on behind it.
    this.time += dt;
    this.wind.uTime.value = this.time;
    // A slow breathing gust across the whole arena, so the field has calm
    // moments and hard ones instead of a constant hum.
    this.wind.uWindStrength.value = 0.72 + 0.38 * Math.sin(this.time * 0.21) * Math.sin(this.time * 0.073 + 1.3);
    this.boundary.update(dt, this.time, ctx.camera);
    this.propSystem.flush();
  }

  dispose() {
    this.unsubs?.forEach((fn) => fn());
    this.foliage?.dispose();
    this.propSystem?.dispose();
    this.monument?.dispose();
    this.boundary?.dispose();
    this.backdrop?.dispose();
    this.terrain?.dispose();
    for (const t of this.textures) t?.dispose();
    this.group?.removeFromParent();
    this.ready = false;
  }
}
