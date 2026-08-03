/**
 * Placement helpers.
 *
 * Uniform random scatter is the single fastest way to make a hand-built
 * environment look procedurally generated: it produces overlaps and voids that
 * the eye reads as broken code. Everything here enforces a minimum spacing and
 * modulates density with a mask, which is what "someone placed these" looks
 * like.
 */

/**
 * Jittered-grid scatter over an annulus. Each grid cell contributes at most one
 * point, offset randomly inside the cell — so spacing is bounded below for free,
 * with none of the retry cost of true Poisson sampling. Ideal for the thousands
 * of grass tufts.
 *
 * `accept(x, z)` returns 0..1 density; the point survives with that probability.
 */
export function jitteredScatter(rng, { rMin = 0, rMax, cell, accept, max = Infinity, out = [] }) {
  const n = Math.ceil((rMax * 2) / cell);
  const start = -rMax;
  const r2min = rMin * rMin, r2max = rMax * rMax;
  // `max` is a point budget, and `out` holds two floats per point. Testing
  // out.length against it directly halves the budget and — because the grid is
  // walked in raster order — truncates the scan partway up the field, leaving
  // one whole side of the arena bare.
  const limit = max * 2;
  for (let iz = 0; iz < n && out.length < limit; iz++) {
    for (let ix = 0; ix < n && out.length < limit; ix++) {
      const x = start + (ix + 0.15 + rng.next() * 0.7) * cell;
      const z = start + (iz + 0.15 + rng.next() * 0.7) * cell;
      const d2 = x * x + z * z;
      if (d2 < r2min || d2 > r2max) continue;
      const p = accept ? accept(x, z) : 1;
      if (p <= 0 || rng.next() > p) continue;
      out.push(x, z);
    }
  }
  return out;
}

/**
 * Dart-thrown points with a hard minimum separation, backed by a uniform grid
 * so the distance test stays O(1). Used for props, where a real minimum
 * distance matters — two barrels intersecting is a bug you can see from orbit.
 */
export class SpacedPoints {
  constructor(minDist, bounds) {
    this.minDist = minDist;
    this.cell = minDist;
    this.bounds = bounds;
    this.n = Math.ceil((bounds * 2) / this.cell) + 1;
    this.grid = new Map();
    this.points = [];
  }

  #key(x, z) {
    const gx = Math.floor((x + this.bounds) / this.cell);
    const gz = Math.floor((z + this.bounds) / this.cell);
    return gz * this.n + gx;
  }

  /** True if (x,z) is at least `minDist` (or `dist`) from everything placed. */
  free(x, z, dist = this.minDist) {
    const gx = Math.floor((x + this.bounds) / this.cell);
    const gz = Math.floor((z + this.bounds) / this.cell);
    const span = Math.ceil(dist / this.cell);
    const d2 = dist * dist;
    for (let dz = -span; dz <= span; dz++) {
      for (let dx = -span; dx <= span; dx++) {
        const list = this.grid.get((gz + dz) * this.n + (gx + dx));
        if (!list) continue;
        for (let i = 0; i < list.length; i += 2) {
          const ex = list[i] - x, ez = list[i + 1] - z;
          if (ex * ex + ez * ez < d2) return false;
        }
      }
    }
    return true;
  }

  add(x, z) {
    const k = this.#key(x, z);
    let list = this.grid.get(k);
    if (!list) this.grid.set(k, (list = []));
    list.push(x, z);
    this.points.push(x, z);
    return true;
  }

  /** Try `tries` candidates from `gen(i)`, keeping the first that fits. */
  tryPlace(gen, tries, dist) {
    for (let i = 0; i < tries; i++) {
      const p = gen(i);
      if (!p) continue;
      if (this.free(p.x, p.z, dist)) {
        this.add(p.x, p.z);
        return p;
      }
    }
    return null;
  }
}
