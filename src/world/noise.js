/**
 * Deterministic noise primitives for the arena.
 *
 * Everything the environment builds — terrain relief, wear masks, texture
 * pixels, scatter jitter — derives from these, so a given seed always rebuilds
 * the exact same arena. That matters more than it sounds: terrain height is
 * queried at runtime by `groundHeight()`, and the mesh is baked at init from the
 * same function. If the two ever disagreed, characters would float.
 *
 * All of this is init-time or query-time scalar math — no allocation anywhere.
 */

export const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const lerp = (a, b, t) => a + (b - a) * t;

export function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0 || 1e-6));
  return t * t * (3 - 2 * t);
}

/** Integer hash -> [0,1). Cheap, well-distributed enough for value noise. */
export function hash2i(x, y, seed = 0) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

export function hash3i(x, y, z, seed = 0) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(z | 0, 2147483647) ^ Math.imul(seed | 0, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

// Quintic fade — C2 continuous, so terrain slopes never show lattice creases.
const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);

/** Value noise, [0,1]. */
export function noise2(x, y, seed = 0) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const ux = fade(x - ix), uy = fade(y - iy);
  const a = hash2i(ix, iy, seed);
  const b = hash2i(ix + 1, iy, seed);
  const c = hash2i(ix, iy + 1, seed);
  const d = hash2i(ix + 1, iy + 1, seed);
  const top = a + (b - a) * ux;
  const bot = c + (d - c) * ux;
  return top + (bot - top) * uy;
}

export function noise3(x, y, z, seed = 0) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const ux = fade(x - ix), uy = fade(y - iy), uz = fade(z - iz);
  const n = (dx, dy, dz) => hash3i(ix + dx, iy + dy, iz + dz, seed);
  const x00 = lerp(n(0, 0, 0), n(1, 0, 0), ux);
  const x10 = lerp(n(0, 1, 0), n(1, 1, 0), ux);
  const x01 = lerp(n(0, 0, 1), n(1, 0, 1), ux);
  const x11 = lerp(n(0, 1, 1), n(1, 1, 1), ux);
  return lerp(lerp(x00, x10, uy), lerp(x01, x11, uy), uz);
}

/** Fractal value noise, [0,1], normalised so octave count doesn't change range. */
export function fbm2(x, y, seed = 0, octaves = 4, lacunarity = 2.03, gain = 0.5) {
  let sum = 0, amp = 1, norm = 0, f = 1;
  for (let o = 0; o < octaves; o++) {
    sum += noise2(x * f, y * f, seed + o * 1013) * amp;
    norm += amp;
    amp *= gain;
    f *= lacunarity;
  }
  return sum / norm;
}

/** Ridged fbm — sharp crests, good for mountain silhouettes and crack fields. */
export function ridge2(x, y, seed = 0, octaves = 4) {
  let sum = 0, amp = 1, norm = 0, f = 1;
  for (let o = 0; o < octaves; o++) {
    const n = 1 - Math.abs(noise2(x * f, y * f, seed + o * 733) * 2 - 1);
    sum += n * n * amp;
    norm += amp;
    amp *= 0.52;
    f *= 2.07;
  }
  return sum / norm;
}

/**
 * Cellular paving field in world metres. `out` gets
 * `[nearest, second nearest, slab hash]`, distances in units of one slab.
 *
 * The slab hash is the reason this isn't `worley2`: paving needs each stone to
 * carry its own tone and its own height, which needs a per-cell identity, and
 * F1/F2 alone don't carry one.
 *
 * Lives here rather than on the terrain because the paving is described twice —
 * once by the mesh (per-slab height steps) and once by the texture that cuts
 * the joints — and the two must agree to the millimetre or the grooves land
 * next to the steps instead of in them.
 */
export const PAVE_SLAB = 0.66;

export function paveCell(x, z, out) {
  const S = 1 / PAVE_SLAB;
  const px = x * S, pz = z * S;
  const ix = Math.floor(px), iz = Math.floor(pz);
  let f1 = 8, f2 = 8, id = 0;
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      const cx = ix + dx, cz = iz + dz;
      const fx = cx + 0.14 + 0.72 * hash2i(cx, cz, 915);
      const fz = cz + 0.14 + 0.72 * hash2i(cx, cz, 916);
      const ax = fx - px, az = fz - pz;
      const d = Math.sqrt(ax * ax + az * az);
      if (d < f1) { f2 = f1; f1 = d; id = hash2i(cx, cz, 917); }
      else if (d < f2) { f2 = d; }
    }
  }
  out[0] = f1;
  out[1] = f2;
  out[2] = id;
  return out;
}

const wrapi = (i, p) => ((i % p) + p) % p;

/**
 * Tileable value noise: lattice indices wrap at `period`, so sampling
 * x,y in [0,period) produces a seamless texture. Canvas textures on the ground
 * tile ~10 times across the arena, and a visible seam would read as a bug.
 */
export function tnoise2(x, y, period, seed = 0) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const ux = fade(x - ix), uy = fade(y - iy);
  const x0 = wrapi(ix, period), x1 = wrapi(ix + 1, period);
  const y0 = wrapi(iy, period), y1 = wrapi(iy + 1, period);
  const a = hash2i(x0, y0, seed);
  const b = hash2i(x1, y0, seed);
  const c = hash2i(x0, y1, seed);
  const d = hash2i(x1, y1, seed);
  const top = a + (b - a) * ux;
  const bot = c + (d - c) * ux;
  return top + (bot - top) * uy;
}

export function tfbm2(x, y, period, seed = 0, octaves = 4, gain = 0.5) {
  let sum = 0, amp = 1, norm = 0, f = 1;
  for (let o = 0; o < octaves; o++) {
    sum += tnoise2(x * f, y * f, period * f, seed + o * 1013) * amp;
    norm += amp;
    amp *= gain;
    f *= 2;
  }
  return sum / norm;
}

/**
 * Tileable cellular (Worley) noise. `out[0]` = distance to nearest feature
 * point, `out[1]` = second nearest. F1 gives pebbles; F2-F1 gives the crack
 * network between them, which is what sells packed dirt.
 */
export function worley2(x, y, period, seed, out) {
  const ix = Math.floor(x), iy = Math.floor(y);
  let f1 = 8, f2 = 8;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const cx = ix + dx, cy = iy + dy;
      const wx = wrapi(cx, period), wy = wrapi(cy, period);
      const px = cx + 0.15 + 0.7 * hash2i(wx, wy, seed);
      const py = cy + 0.15 + 0.7 * hash2i(wx, wy, seed + 7717);
      const ax = px - x, ay = py - y;
      const d = Math.sqrt(ax * ax + ay * ay);
      if (d < f1) { f2 = f1; f1 = d; } else if (d < f2) { f2 = d; }
    }
  }
  out[0] = f1;
  out[1] = f2;
  return out;
}
