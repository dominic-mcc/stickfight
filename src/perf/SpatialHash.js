import { PERF } from './perfConfig.js';

/**
 * Uniform-grid spatial hash over the XZ plane, rebuilt once per frame.
 *
 * Built as a counting sort into flat Int32Arrays rather than the usual
 * Map<cellKey, Array> — a map of arrays allocates a bucket per occupied cell
 * every rebuild, which is exactly the per-frame garbage this subsystem exists
 * to prevent. Here a rebuild is two linear passes over preallocated memory:
 * zero allocation once the entity count has stopped growing.
 *
 * Because cells are numbered row-major and the sort is stable by cell index,
 * a whole row of cells is one contiguous slice — so a query walks memory
 * forwards instead of hopping between buckets.
 *
 * Query cost for radius r is ~(2r/cell)² cells, so proximity checks that were
 * O(n²) over the monster list become O(n · k) with k ≈ the number of things
 * actually near you.
 *
 *   const hash = ctx.get('perf')?.spatialHash;
 *   const n = hash?.queryCircle(x, z, 3.0, myScratchArray) ?? 0;
 *   for (let i = 0; i < n; i++) { const other = hash.items[myScratchArray[i]]; }
 */
export class SpatialHash {
  constructor({ cellSize = PERF.hash.cellSize, extent = PERF.hash.extent, capacity = PERF.hash.capacity } = {}) {
    this.cellSize = cellSize;
    this.inv = 1 / cellSize;
    this.extent = extent;
    this.dim = Math.max(1, Math.ceil((extent * 2) / cellSize));
    this.origin = -extent;

    const cells = this.dim * this.dim;
    this.cellStart = new Int32Array(cells + 1);
    this.cursor = new Int32Array(cells + 1);
    this.order = new Int32Array(capacity);   // item indices, grouped by cell
    this.cellOf = new Int32Array(capacity);
    this.px = new Float32Array(capacity);    // positions cached alongside, so the
    this.pz = new Float32Array(capacity);    // inner loop never chases a pointer
    this.pr = new Float32Array(capacity);

    this.items = null;
    this.count = 0;
    this.occupied = 0;
    this.maxBucket = 0;
    this.maxRadius = 0;
  }

  get cells() { return this.dim * this.dim; }

  #grow(n) {
    let cap = this.order.length;
    while (cap < n) cap *= 2;
    // Only runs when a wave is bigger than every wave before it — never in
    // steady state. Doubling means it converges after the first few waves.
    this.order = new Int32Array(cap);
    this.cellOf = new Int32Array(cap);
    this.px = new Float32Array(cap);
    this.pz = new Float32Array(cap);
    this.pr = new Float32Array(cap);
  }

  #cellIndex(x, z) {
    let cx = ((x - this.origin) * this.inv) | 0;
    let cz = ((z - this.origin) * this.inv) | 0;
    // Clamp rather than reject: a monster punted past the arena wall must stay
    // findable, or it silently stops interacting with anything.
    if (cx < 0) cx = 0; else if (cx >= this.dim) cx = this.dim - 1;
    if (cz < 0) cz = 0; else if (cz >= this.dim) cz = this.dim - 1;
    return cz * this.dim + cx;
  }

  /**
   * Rebuild from a live array. Items are addressed by index into `items`, so a
   * caller recovers the object with `hash.items[idx]`.
   *
   * @param {Array} items entities exposing `.pos` (Vector3-ish) and optional `.radius`
   * @param {(item:any)=>boolean} [accept] filter — skip corpses, dead entities, etc.
   */
  build(items, accept) {
    this.items = items;
    const n = items ? items.length : 0;
    if (n > this.order.length) this.#grow(n);

    this.cellStart.fill(0);

    // Pass 1: histogram. cellStart[c+1] temporarily holds the count for cell c.
    let live = 0;
    let maxR = 0;
    for (let i = 0; i < n; i++) {
      const it = items[i];
      if (accept && !accept(it)) continue;
      const p = it.pos;
      if (!p) continue;
      this.cellStart[this.#cellIndex(p.x, p.z) + 1]++;
      if (it.radius > maxR) maxR = it.radius;
      live++;
    }
    this.count = live;
    this.maxRadius = maxR;

    // Prefix sum, collecting occupancy stats on the way through.
    let occupied = 0;
    let maxBucket = 0;
    const last = this.cellStart.length - 1;
    for (let c = 0; c < last; c++) {
      const k = this.cellStart[c + 1];
      if (k > 0) { occupied++; if (k > maxBucket) maxBucket = k; }
      this.cellStart[c + 1] = this.cellStart[c] + k;
    }
    this.occupied = occupied;
    this.maxBucket = maxBucket;
    this.cursor.set(this.cellStart);

    // Pass 2: scatter into the sorted slot for each item's cell.
    for (let i = 0; i < n; i++) {
      const it = items[i];
      if (accept && !accept(it)) continue;
      const p = it.pos;
      if (!p) continue;
      const c = this.#cellIndex(p.x, p.z);
      const dst = this.cursor[c]++;
      this.order[dst] = i;
      this.cellOf[dst] = c;
      this.px[dst] = p.x;
      this.pz[dst] = p.z;
      this.pr[dst] = it.radius || 0;
    }
  }

  #clampLo(v) { return v < 0 ? 0 : v >= this.dim ? this.dim - 1 : v; }

  /**
   * Indices of every item whose centre — optionally expanded by its own radius
   * — falls inside the circle.
   *
   * @param {number[]} out caller-owned scratch array; truncated in place, never replaced
   * @param {boolean} [padByRadius] treat items as discs; use for overlap tests
   * @returns {number} how many entries of `out` are valid
   */
  queryCircle(x, z, r, out, padByRadius = false) {
    out.length = 0;
    if (this.count === 0 || r <= 0) return 0;

    // When testing discs, the scan window has to reach far enough that a large
    // creature whose centre is outside the circle but whose body overlaps it
    // still lands in a visited cell.
    const scan = padByRadius ? r + this.maxRadius : r;
    const x0 = this.#clampLo(((x - scan - this.origin) * this.inv) | 0);
    const x1 = this.#clampLo(((x + scan - this.origin) * this.inv) | 0);
    const z0 = this.#clampLo(((z - scan - this.origin) * this.inv) | 0);
    const z1 = this.#clampLo(((z + scan - this.origin) * this.inv) | 0);

    const r2 = r * r;
    for (let cz = z0; cz <= z1; cz++) {
      const row = cz * this.dim;
      const s = this.cellStart[row + x0];
      const e = this.cellStart[row + x1 + 1];
      for (let k = s; k < e; k++) {
        const dx = this.px[k] - x;
        const dz = this.pz[k] - z;
        const d2 = dx * dx + dz * dz;
        if (padByRadius) {
          const reach = r + this.pr[k];
          if (d2 > reach * reach) continue;
        } else if (d2 > r2) continue;
        out.push(this.order[k]);
      }
    }
    return out.length;
  }

  /**
   * Callback form: identical coverage, touches no arrays at all, so this is the
   * one to use inside fixedUpdate.
   *
   * @param {(item:any, index:number, distSq:number, arg:any)=>void} fn
   */
  forEachInRadius(x, z, r, fn, arg) {
    if (this.count === 0 || r <= 0) return 0;
    const x0 = this.#clampLo(((x - r - this.origin) * this.inv) | 0);
    const x1 = this.#clampLo(((x + r - this.origin) * this.inv) | 0);
    const z0 = this.#clampLo(((z - r - this.origin) * this.inv) | 0);
    const z1 = this.#clampLo(((z + r - this.origin) * this.inv) | 0);

    const r2 = r * r;
    let hits = 0;
    for (let cz = z0; cz <= z1; cz++) {
      const row = cz * this.dim;
      const s = this.cellStart[row + x0];
      const e = this.cellStart[row + x1 + 1];
      for (let k = s; k < e; k++) {
        const dx = this.px[k] - x;
        const dz = this.pz[k] - z;
        const d2 = dx * dx + dz * dz;
        if (d2 > r2) continue;
        const idx = this.order[k];
        fn(this.items[idx], idx, d2, arg);
        hits++;
      }
    }
    return hits;
  }

  /** Index of the closest item within `maxR`, or -1. Skips `exclude`. */
  nearest(x, z, maxR, exclude = -1) {
    let best = -1;
    let bestD2 = maxR * maxR;
    if (this.count === 0) return best;

    const x0 = this.#clampLo(((x - maxR - this.origin) * this.inv) | 0);
    const x1 = this.#clampLo(((x + maxR - this.origin) * this.inv) | 0);
    const z0 = this.#clampLo(((z - maxR - this.origin) * this.inv) | 0);
    const z1 = this.#clampLo(((z + maxR - this.origin) * this.inv) | 0);

    for (let cz = z0; cz <= z1; cz++) {
      const row = cz * this.dim;
      const s = this.cellStart[row + x0];
      const e = this.cellStart[row + x1 + 1];
      for (let k = s; k < e; k++) {
        const idx = this.order[k];
        if (idx === exclude) continue;
        const dx = this.px[k] - x;
        const dz = this.pz[k] - z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestD2) { bestD2 = d2; best = idx; }
      }
    }
    return best;
  }

  /** Squared distance to the nearest item within `maxR`, or Infinity. */
  nearestDistSq(x, z, maxR) {
    const i = this.nearest(x, z, maxR);
    if (i < 0) return Infinity;
    const p = this.items[i].pos;
    const dx = p.x - x, dz = p.z - z;
    return dx * dx + dz * dz;
  }

  clear() {
    this.count = 0;
    this.occupied = 0;
    this.maxBucket = 0;
    this.cellStart.fill(0);
  }
}
