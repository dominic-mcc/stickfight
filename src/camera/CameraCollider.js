import * as THREE from 'three';

/**
 * Camera occlusion queries.
 *
 * The engine has no physics library by design, so this keeps its own flat cache
 * of world-space AABBs harvested from the scene graph and answers a swept-sphere
 * query against them analytically. Three properties matter:
 *
 *  1. **Zero allocation per query.** Boxes live in one preallocated Float64Array,
 *     not an array of Box3s, and the sweep is scalar maths over that buffer.
 *     `Raycaster.intersectObjects` allocates a result array every call, which is
 *     exactly the thing the perf budget forbids at 60Hz.
 *  2. **A sphere, not a ray.** A ray-cast camera snags on the *edge* of geometry
 *     and lets the near plane slice through the wall next to it. Sweeping a sphere
 *     of `collisionRadius` keeps the whole frustum mouth clear.
 *  3. **Conservative, never optimistic.** The sphere sweep is approximated by
 *     inflating each AABB by the radius (a Minkowski sum with a box instead of a
 *     sphere). That over-reports slightly at box corners — the camera stops a few
 *     centimetres early. Erring toward "too safe" is invisible; erring the other
 *     way puts the wall's interior on screen.
 */

const MAX_COLLIDERS = 256;
const STRIDE = 6;                 // minX, minY, minZ, maxX, maxY, maxZ
const MIN_FEATURE_SIZE = 0.45;    // below this the camera should glide over, not swerve around
const MAX_FEATURE_SIZE = 14;      // above this it is terrain or a shell, not an obstacle
// An occluder has to be tall enough to actually hide the player. Sticks, pebbles
// and ground debris are wide but flat, and swerving the boom around a twig lying
// in the dirt is worse than gliding through it.
const MIN_OCCLUDER_HEIGHT = 0.5;
const EPS = 1e-6;

// Instanced meshes with more members than this are foliage, debris or scatter by
// definition in this project — colliding with individual grass blades would make
// the camera twitch its way across the arena.
const INSTANCE_LIMIT = 320;
// Only instances this close to the player can occlude a 4.5m boom, and harvesting
// the whole ring would spend the collider budget on stones behind the camera.
const FOCUS_RADIUS = 15;
const FOCUS_R2 = FOCUS_RADIUS * FOCUS_RADIUS;

const _box = new THREE.Box3();
const _mat = new THREE.Matrix4();

export class CameraCollider {
  /** flat [minX,minY,minZ,maxX,maxY,maxZ] × N, world space */
  #boxes = new Float64Array(MAX_COLLIDERS * STRIDE);
  #count = 0;

  #stack = [];          // reused traversal stack — no closures, no recursion
  #skip = new Set();    // subtree roots to ignore (player, monsters)
  #firstBuild = true;
  #focusX = 0;
  #focusZ = 0;

  get count() { return this.#count; }

  /**
   * Re-harvest colliders from the scene. Measured at a few microseconds for an
   * arena's worth of props, but it walks the graph and touches every geometry
   * bound, so the camera runs it on a 1Hz timer and on wave transitions rather
   * than per frame — the geometry it cares about is static by definition.
   */
  rebuild(ctx) {
    this.#count = 0;
    this.#skip.clear();

    // Actors must never occlude the camera: the player is what we are framing,
    // and monsters swinging past the lens would make the rig kick constantly.
    const player = ctx.get('combat')?.player;
    if (player?.pos) { this.#focusX = player.pos.x; this.#focusZ = player.pos.z; }
    if (player?.root) this.#skip.add(player.root);
    const monsters = ctx.get('ai')?.monsters;
    if (Array.isArray(monsters)) {
      for (let i = 0; i < monsters.length; i++) {
        const r = monsters[i]?.root;
        if (r) this.#skip.add(r);
      }
    }
    // VFX and UI subsystems may park their whole pool under one group.
    const vfxRoot = ctx.get('vfx')?.root;
    if (vfxRoot) this.#skip.add(vfxRoot);

    // World-space bounds are only meaningful against fresh matrices. Rendering
    // refreshes the graph every frame, so during play a normal (non-forced) pass
    // is enough — matrices are at worst one frame stale, which is nothing for
    // static props. Only the very first build, which happens before any frame has
    // rendered, has to force: without it every box would be harvested off an
    // identity matrix and the camera would collide with phantoms at the origin.
    ctx.scene?.updateMatrixWorld(this.#firstBuild);
    this.#firstBuild = false;

    // Preference order, most trustworthy first: an explicit list from the world
    // subsystem, then its root group, then the whole scene. Narrowing the scan
    // matters because anything spawned between rebuilds (a monster, a prop) would
    // otherwise be mistaken for a wall until the next pass.
    const world = ctx.get('world');
    const declared = world?.getCameraColliders?.() ?? world?.cameraColliders ?? null;
    let roots;
    if (Array.isArray(declared) && declared.length && declared[0]?.isObject3D) {
      roots = declared;
    } else {
      const worldRoot = world?.root ?? world?.group ?? null;
      roots = worldRoot?.isObject3D ? worldRoot.children : ctx.scene?.children;
    }
    if (!roots) return;

    const stack = this.#stack;
    stack.length = 0;
    for (let i = roots.length - 1; i >= 0; i--) stack.push(roots[i]);

    while (stack.length) {
      const o = stack.pop();
      if (!o || o.visible === false || this.#skip.has(o)) continue;
      if (o.userData?.cameraCollide === false) continue;

      const optedIn = o.userData?.cameraCollide === true;

      // The arena's real occluders — the standing stones, the crates, the barrels
      // — are all instanced, so refusing to collide with instanced geometry (the
      // easy way to avoid colliding with grass) means refusing to collide with
      // anything the player can actually stand behind. Instances are harvested
      // individually instead, filtered by member count, feature size and distance.
      if (o.isInstancedMesh) { this.#addInstanced(o, optedIn); }
      else if (o.isMesh && !o.isSkinnedMesh) this.#addMesh(o, optedIn);

      const kids = o.children;
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      if (this.#count >= MAX_COLLIDERS) break;
    }
    stack.length = 0;
  }

  /**
   * Harvest an instanced mesh's members as individual boxes.
   *
   * Three filters, in cost order: member count (scatter is never an occluder),
   * then per-instance world size (a 20cm pebble is not a wall), then distance to
   * the player (a stone on the far side of the arena cannot occlude a 4.5m boom).
   * Anything explicitly opted in with `userData.cameraCollide === true` skips the
   * count and size filters but still respects the distance one.
   */
  #addInstanced(mesh, optedIn) {
    const n = mesh.count | 0;
    if (n <= 0) return;
    if (!optedIn && n > INSTANCE_LIMIT) return;

    const geom = mesh.geometry;
    if (!geom) return;
    if (!geom.boundingBox) geom.computeBoundingBox();
    const bb = geom.boundingBox;
    if (!bb) return;
    // Cheap reject on the untransformed bound: grass and pebbles never make it
    // past this, so the per-instance loop below only ever runs for real props.
    if (!optedIn) {
      const gx = bb.max.x - bb.min.x, gy = bb.max.y - bb.min.y, gz = bb.max.z - bb.min.z;
      if (Math.max(gx, gy, gz) < MIN_FEATURE_SIZE * 0.5) return;
    }

    const arr = mesh.instanceMatrix?.array;
    if (!arr) return;

    for (let i = 0; i < n && this.#count < MAX_COLLIDERS; i++) {
      _mat.fromArray(arr, i * 16);
      _mat.premultiply(mesh.matrixWorld);

      // Reject on the instance's own translation before doing the box work.
      const tx = _mat.elements[12], tz = _mat.elements[14];
      const dx = tx - this.#focusX, dz = tz - this.#focusZ;
      if (dx * dx + dz * dz > FOCUS_R2) continue;

      _box.copy(bb).applyMatrix4(_mat);
      const sx = _box.max.x - _box.min.x;
      const sy = _box.max.y - _box.min.y;
      const sz = _box.max.z - _box.min.z;
      if (!optedIn && (Math.max(sx, sz) < MIN_FEATURE_SIZE || sy < MIN_OCCLUDER_HEIGHT)) continue;
      if (!Number.isFinite(sx + sy + sz)) continue;

      const k = this.#count * STRIDE;
      const b = this.#boxes;
      b[k] = _box.min.x; b[k + 1] = _box.min.y; b[k + 2] = _box.min.z;
      b[k + 3] = _box.max.x; b[k + 4] = _box.max.y; b[k + 5] = _box.max.z;
      this.#count++;
    }
  }

  #addMesh(mesh, optedIn) {
    if (this.#count >= MAX_COLLIDERS) return;
    const mat = mesh.material;
    if (!optedIn && mat && !Array.isArray(mat)) {
      // Transparent planes and un-tonemapped surfaces are effects, not walls.
      if (mat.transparent === true || mat.toneMapped === false) return;
    }
    const geom = mesh.geometry;
    if (!geom) return;
    if (!geom.boundingBox) geom.computeBoundingBox();
    const bb = geom.boundingBox;
    if (!bb) return;

    // AABB of the transformed AABB. Slightly loose for rotated props, which is
    // the safe direction — see the class comment.
    _box.copy(bb).applyMatrix4(mesh.matrixWorld);
    const sx = _box.max.x - _box.min.x;
    const sy = _box.max.y - _box.min.y;
    const sz = _box.max.z - _box.min.z;
    if (!optedIn && (Math.max(sx, sz) < MIN_FEATURE_SIZE || sy < MIN_OCCLUDER_HEIGHT)) return;
    // The other end of the scale: a box this wide is the terrain, a ground plane
    // or a sky shell, and treating its AABB as a wall would stop the boom dead in
    // open ground. Ground clearance is solved analytically instead — see the
    // floor sweep — which is both correct on slopes and free.
    if (!optedIn && Math.max(sx, sz) > MAX_FEATURE_SIZE) return;
    if (!Number.isFinite(sx + sy + sz)) return;

    const i = this.#count * STRIDE;
    const b = this.#boxes;
    b[i] = _box.min.x; b[i + 1] = _box.min.y; b[i + 2] = _box.min.z;
    b[i + 3] = _box.max.x; b[i + 4] = _box.max.y; b[i + 5] = _box.max.z;
    this.#count++;
  }

  /**
   * Sweep a sphere of `radius` from (ox,oy,oz) along (dx,dy,dz) — a full-length
   * displacement, not a unit direction — and return the first blocked fraction
   * in [0,1]. 1 means the path is clear.
   *
   * Boxes whose *inflated* bounds already contain the origin get a deflated
   * radius instead of being skipped. Standing the player flush against a wall
   * puts the pivot inside that wall's inflated box, and a naive test then either
   * returns t=0 (camera collapses into the player's skull) or drops the wall
   * entirely (camera sails through it). Shrinking the sphere to just fit the gap
   * keeps the wall blocking with whatever clearance actually exists.
   */
  sweep(ox, oy, oz, dx, dy, dz, radius) {
    let best = 1;
    const b = this.#boxes;
    const n = this.#count;

    for (let k = 0; k < n; k++) {
      const i = k * STRIDE;
      const bx0 = b[i], by0 = b[i + 1], bz0 = b[i + 2];
      const bx1 = b[i + 3], by1 = b[i + 4], bz1 = b[i + 5];

      // Distance from the origin to the raw box, clamped per axis.
      const qx = ox < bx0 ? bx0 - ox : (ox > bx1 ? ox - bx1 : 0);
      const qy = oy < by0 ? by0 - oy : (oy > by1 ? oy - by1 : 0);
      const qz = oz < bz0 ? bz0 - oz : (oz > bz1 ? oz - bz1 : 0);
      const gap2 = qx * qx + qy * qy + qz * qz;

      let rr = radius;
      if (gap2 < radius * radius) {
        const gap = Math.sqrt(gap2);
        if (gap < 0.02) continue;   // pivot is genuinely inside solid geometry; nothing sane to clamp against
        rr = gap - 0.01;
      }

      const minX = bx0 - rr, minY = by0 - rr, minZ = bz0 - rr;
      const maxX = bx1 + rr, maxY = by1 + rr, maxZ = bz1 + rr;

      let tmin = 0;
      let tmax = best;

      // X slab
      if (dx > -EPS && dx < EPS) {
        if (ox < minX || ox > maxX) continue;
      } else {
        const inv = 1 / dx;
        let t1 = (minX - ox) * inv;
        let t2 = (maxX - ox) * inv;
        if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
        if (t1 > tmin) tmin = t1;
        if (t2 < tmax) tmax = t2;
        if (tmin > tmax) continue;
      }
      // Y slab
      if (dy > -EPS && dy < EPS) {
        if (oy < minY || oy > maxY) continue;
      } else {
        const inv = 1 / dy;
        let t1 = (minY - oy) * inv;
        let t2 = (maxY - oy) * inv;
        if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
        if (t1 > tmin) tmin = t1;
        if (t2 < tmax) tmax = t2;
        if (tmin > tmax) continue;
      }
      // Z slab
      if (dz > -EPS && dz < EPS) {
        if (oz < minZ || oz > maxZ) continue;
      } else {
        const inv = 1 / dz;
        let t1 = (minZ - oz) * inv;
        let t2 = (maxZ - oz) * inv;
        if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
        if (t1 > tmin) tmin = t1;
        if (t2 < tmax) tmax = t2;
        if (tmin > tmax) continue;
      }

      if (tmin > 0 && tmin < best) best = tmin;
    }
    return best;
  }

  /**
   * Keep the camera inside the arena shell. The wall is authored as a cylinder in
   * Config, so solving it analytically is both exact and immune to however the
   * world subsystem chose to tessellate it.
   */
  static sweepCylinder(ox, oz, dx, dz, limitRadius) {
    const a = dx * dx + dz * dz;
    if (a < EPS) return 1;
    const c = ox * ox + oz * oz - limitRadius * limitRadius;
    // Pivot already outside the shell (debug teleport, knockback overshoot):
    // clamping here would slam the camera into the player, so just stand down.
    if (c > 0) return 1;
    const bq = 2 * (ox * dx + oz * dz);
    const disc = bq * bq - 4 * a * c;
    if (disc <= 0) return 1;
    const t = (-bq + Math.sqrt(disc)) / (2 * a);   // exiting root
    return t > 0 && t < 1 ? t : 1;
  }

  /** Fraction of the segment before it dips below `planeY`. */
  static sweepFloor(oy, dy, planeY) {
    if (dy > -EPS) return 1;                 // moving up or level: can't hit a floor
    const t = (planeY - oy) / dy;
    return t > 0 && t < 1 ? t : 1;
  }

  dispose() {
    this.#count = 0;
    this.#skip.clear();
    this.#stack.length = 0;
  }
}
