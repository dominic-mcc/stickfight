import * as THREE from 'three';
import { tfbm2, worley2, clamp01, lerp, smoothstep, hash2i, noise3, paveCell } from './noise.js';

/**
 * Every texture in the arena is painted here at load time. Nothing is
 * downloaded — the whole environment ships as maths, which keeps the payload at
 * zero bytes and lets the palette be tuned as code.
 *
 * Cost is ~40ms total on a laptop; it happens once, inside init, while the
 * loading screen is still up.
 */

const _w = [0, 0];

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function finish(canvas, { srgb = true, repeat = true, aniso = 4 } = {}) {
  const t = new THREE.CanvasTexture(canvas);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  t.anisotropy = aniso;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

/** sRGB hex -> [r,g,b] bytes, for direct ImageData writes. */
function rgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mixInto(out, a, b, t) {
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  out[2] = a[2] + (b[2] - a[2]) * t;
  return out;
}

/**
 * Sobel a height field into a tangent-space normal map. Wraps at the edges so
 * the normals stay seamless with the albedo that produced them.
 */
function normalFromHeight(height, size, strength, aniso, repeat = true) {
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const at = (x, y) => height[((y + size) % size) * size + ((x + size) % size)];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1))
        - (at(x - 1, y - 1) + 2 * at(x - 1, y) + at(x - 1, y + 1));
      const dy = (at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1))
        - (at(x - 1, y - 1) + 2 * at(x, y - 1) + at(x + 1, y - 1));
      let nx = -dx * strength, ny = -dy * strength, nz = 1;
      const inv = 1 / Math.sqrt(nx * nx + ny * ny + 1);
      nx *= inv; ny *= inv; nz *= inv;
      const i = (y * size + x) * 4;
      d[i] = (nx * 0.5 + 0.5) * 255;
      d[i + 1] = (ny * 0.5 + 0.5) * 255;
      d[i + 2] = nz * 255;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return finish(canvas, { srgb: false, aniso, repeat });
}

/**
 * Packed-dirt ground: fbm mottling for the macro blotches, a cellular field for
 * pebbles (F1) and the dried crack network between them (F2-F1). The albedo and
 * the height that generates the normal map come out of the same loop, so the
 * lighting always agrees with what you see.
 */
export function makeGroundTextures(size, seed, aniso) {
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const height = new Float32Array(size * size);

  // High-key and close to neutral on purpose. The ground's hue lives in the
  // mesh's vertex colours — where it can vary across the whole arena instead of
  // repeating every 5 metres — and this map contributes only luminance detail.
  // Author it as a full-strength brown albedo and the two multiplies stack into
  // mud, and the tiling becomes the loudest thing on screen.
  // Range widened at both ends. The previous pair spanned 1.6:1 in value, which
  // after being multiplied by a mid-value vertex colour left the floor with
  // almost no contrast at half-metre scale — and the floor is most of the
  // frame. This spans 2.4:1, which is what packed dirt actually does under a
  // low sun, without pushing the hue: the colour still lives in the mesh's
  // vertex colours where it can vary across the whole arena.
  const dark = rgb('#6d6458');
  const mid = rgb('#a89e90');
  const light = rgb('#ddd4c4');
  const pebble = rgb('#cbc6b8');
  const crackC = rgb('#514a40');
  const out = [0, 0, 0];

  const P = 8;                    // lattice period -> seamless at the texture edge
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * P, v = (y / size) * P;
      const macro = tfbm2(u, v, P, seed, 4);
      const grain = tfbm2(u * 7, v * 7, P * 7, seed + 31, 2);

      worley2(u * 6.5, v * 6.5, P * 6.5, seed + 77, _w);
      // Gravel comes in patches. Gating the cellular field behind the macro
      // fbm is the difference between "dirt with stones in it" and a tiled
      // mosaic — an unmasked Worley field covers the ground evenly and the eye
      // immediately reads the regularity as a pattern, not as ground.
      const gravel = smoothstep(0.44, 0.72, macro);
      // Cracks get their own mask at a different frequency, so gravel patches
      // and dried-out patches don't coincide and neither covers the whole
      // surface. An ungated cellular field tiles into visible honeycomb the
      // moment the camera drops to eye level.
      // Cracks are gated hard and kept fine. Cell size is the whole game here:
      // at the previous frequency one Worley cell was about 1.6m of world, so
      // the crack network drew a honeycomb the size of the player across the
      // foreground and the floor read as chicken wire. At 6.5 a cell is ~0.85m
      // and the same field reads as dried earth.
      const dried = smoothstep(0.56, 0.86, tfbm2(u * 0.55, v * 0.55, P, seed + 133, 3));
      const peb = smoothstep(0.3, 0.04, _w[0]) * gravel;
      const crack = smoothstep(0.05, 0.004, _w[1] - _w[0]) * dried;

      let t = clamp01(macro * 0.72 + grain * 0.38 - 0.05);
      mixInto(out, dark, mid, smoothstep(0.15, 0.62, t));
      mixInto(out, out, light, smoothstep(0.6, 0.95, t));
      mixInto(out, out, pebble, peb * 0.22);
      mixInto(out, out, crackC, crack * 0.42);

      // Fine per-pixel dither breaks the smooth interpolation of value noise;
      // without it the ground reads as blurry plastic at grazing angles.
      const dither = (hash2i(x, y, seed + 5) - 0.5) * 14;
      const i = (y * size + x) * 4;
      d[i] = clamp01((out[0] + dither) / 255) * 255;
      d[i + 1] = clamp01((out[1] + dither) / 255) * 255;
      d[i + 2] = clamp01((out[2] + dither) / 255) * 255;
      d[i + 3] = 255;

      // The crack's contribution to the height field was the real offender:
      // a deep groove catches a specular ridge on both lips and the network
      // lights up as a bright lattice under a low key. Shallow it right out.
      height[y * size + x] = macro * 0.55 + grain * 0.24 + peb * 0.14 - crack * 0.16;
    }
  }
  ctx.putImageData(img, 0, 0);

  return {
    map: finish(canvas, { aniso }),
    normalMap: normalFromHeight(height, size, 0.95, aniso),
  };
}

/**
 * The medallion's paving, as an albedo + normal pair.
 *
 * The joints used to live in the mesh — a groove cut into the vertex positions
 * and a dark line in the vertex colours. It could never have worked: a dressed
 * paving joint is four centimetres wide and the pad's vertex spacing is eight,
 * so every joint fell straight through the sampling grid and came out as a
 * smooth valley. The review's word for the result was "quilted", which is
 * exactly what an undersampled groove looks like.
 *
 * A texel is a millimetre-scale sample, so this is where a joint belongs. The
 * mesh keeps the *per-slab height steps*, because those are decimetre-scale and
 * geometry does them better than a normal map ever will; the map cuts the joint
 * between them. Both read the same `paveCell` field, so the groove lands in the
 * step rather than beside it.
 *
 * Non-tiling and pad-local: `span` metres of world map onto the whole image,
 * clamped, so it is authored once for one object and the paving never repeats.
 */
export function makePavingTextures(size, span, aniso) {
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const height = new Float32Array(size * size);

  // High-key like the ground map, for the same reason: the pad's colour is
  // authored in the mesh's vertex colours, and a saturated albedo underneath
  // would multiply into mud and fight it.
  const dark = rgb('#6f6a5f');
  const mid = rgb('#a9a396');
  const light = rgb('#dcd6c6');
  const jointC = rgb('#5b5348');
  const out = [0, 0, 0];
  const cell = [0, 0, 0];
  // Fade the paving structure out before the pad's rim, so the outer band that
  // dissolves into the dirt has no slab pattern hiding in it.
  const FADE0 = span * 0.34, FADE1 = span * 0.45;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const wx = ((x + 0.5) / size - 0.5) * span;
      const wz = ((y + 0.5) / size - 0.5) * span;
      paveCell(wx, wz, cell);
      const rr = Math.hypot(wx, wz);
      const off = 1 - smoothstep(FADE0, FADE1, rr);

      // Distance in from the slab edge, in slab units. ~0.06 is four
      // centimetres, which is a real dressed joint.
      const j = cell[1] - cell[0];
      const joint = smoothstep(0.062, 0.016, j) * off;
      // A chamfered arris just inside the joint: dressed stone is never square
      // at the edge, and the bright lip is what makes a groove read as *cut*
      // rather than as a dark line painted on a flat surface.
      const arris = smoothstep(0.14, 0.062, j) * (1 - joint) * off;

      // Per-slab face tone, plus grain inside the face.
      const slab = hash2i(Math.round(cell[2] * 9973), 7, 31);
      const grain = noise3(wx * 7.5, 0, wz * 7.5, 61);
      const speck = noise3(wx * 31, 0, wz * 31, 88);
      let t = clamp01(0.22 + slab * 0.5 * off + grain * 0.32 + (speck - 0.5) * 0.16);
      mixInto(out, dark, mid, smoothstep(0.05, 0.6, t));
      mixInto(out, out, light, smoothstep(0.55, 1.0, t));
      // Pitting and scuff, so no two square feet of the pad match.
      const pit = clamp01(noise3(wx * 15, 0, wz * 15, 39) * 1.5 - 0.62);
      mixInto(out, out, dark, pit * 0.4 * off);
      mixInto(out, out, light, arris * 0.2);
      // Weighted well short of solid: a joint painted to the full grout colour
      // turns the pad into leaded glass, which is what the first pass did. The
      // groove's job is done by the normal map shading it; the albedo only has
      // to confirm that grit has collected down there.
      mixInto(out, out, jointC, joint * 0.48);

      const i = (y * size + x) * 4;
      const dither = (hash2i(x, y, 404) - 0.5) * 12;
      d[i] = clamp01((out[0] + dither) / 255) * 255;
      d[i + 1] = clamp01((out[1] + dither) / 255) * 255;
      d[i + 2] = clamp01((out[2] + dither) / 255) * 255;
      d[i + 3] = 255;

      // Flat slab faces, a hard trench at the joint, a short bevel between the
      // two. Flat is the point: a slab face that undulates is a cobble, and
      // cobbles were what this pad used to look like.
      height[y * size + x] = 1
        - joint * 0.9
        - arris * 0.3
        + grain * 0.05
        - pit * 0.12 * off;
    }
  }
  ctx.putImageData(img, 0, 0);

  return {
    map: finish(canvas, { repeat: false, aniso }),
    // Strong: the whole point is that a 4cm groove shades itself against the
    // key light from a metre away, where the old vertex groove went soft.
    normalMap: normalFromHeight(height, size, 2.1, aniso, false),
  };
}

/**
 * Weathered plank wood for barrels, crates and posts. Grain streaks run along V
 * (the lathe/extrusion axis) and seams cut across U, which lines up with how
 * both a barrel stave and a crate slat are actually built.
 */
export function makeWoodTexture(size, seed, aniso) {
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;

  const dark = rgb('#5c3a20');
  const mid = rgb('#8d5c30');
  const light = rgb('#c08f52');
  const out = [0, 0, 0];
  const P = 8;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * P, v = (y / size) * P;
      // Heavily anisotropic sampling: high frequency across the plank, low
      // along it. That single ratio is what makes noise read as wood grain.
      const grain = tfbm2(u * 9, v * 0.8, P * 9, seed, 3);
      const knots = tfbm2(u * 2, v * 0.5, P * 2, seed + 91, 2);
      const ring = Math.abs(Math.sin((grain * 6 + knots * 2) * Math.PI));

      let t = clamp01(0.28 + ring * 0.55 + (knots - 0.5) * 0.35);
      mixInto(out, dark, mid, smoothstep(0.05, 0.55, t));
      mixInto(out, out, light, smoothstep(0.5, 1.0, t));

      // plank seams every eighth of U, softened so they don't read as a grid
      const seam = smoothstep(0.045, 0.0, Math.abs(((u * 1.5) % 1) - 0.5) - 0.44);
      mixInto(out, out, dark, seam * 0.85);

      const i = (y * size + x) * 4;
      const dither = (hash2i(x, y, seed + 3) - 0.5) * 10;
      d[i] = clamp01((out[0] + dither) / 255) * 255;
      d[i + 1] = clamp01((out[1] + dither) / 255) * 255;
      d[i + 2] = clamp01((out[2] + dither) / 255) * 255;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return finish(canvas, { aniso });
}

/** Weathered granite for pillars and rubble: mottled speckle plus fracture lines. */
export function makeStoneTexture(size, seed, aniso) {
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;

  const dark = rgb('#4e4a44');
  const mid = rgb('#87837a');
  const light = rgb('#bab5a6');
  const out = [0, 0, 0];
  const P = 8;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * P, v = (y / size) * P;
      const macro = tfbm2(u * 2, v * 2, P * 2, seed, 4);
      const speck = tfbm2(u * 12, v * 12, P * 12, seed + 17, 2);
      worley2(u * 3, v * 3, P * 3, seed + 5, _w);
      const frac = smoothstep(0.1, 0.0, _w[1] - _w[0]);

      let t = clamp01(macro * 0.7 + speck * 0.45 - 0.1);
      mixInto(out, dark, mid, smoothstep(0.1, 0.6, t));
      mixInto(out, out, light, smoothstep(0.55, 0.95, t));
      mixInto(out, out, dark, frac * 0.7);

      const i = (y * size + x) * 4;
      const dither = (hash2i(x, y, seed + 9) - 0.5) * 12;
      d[i] = clamp01((out[0] + dither) / 255) * 255;
      d[i + 1] = clamp01((out[1] + dither) / 255) * 255;
      d[i + 2] = clamp01((out[2] + dither) / 255) * 255;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return finish(canvas, { aniso });
}

/**
 * Arena banner. The emblem is a deliberately crude painting of a stick figure
 * holding a stick — the joke only lands if it looks hand-daubed, so every
 * stroke is offset by noise and the paint is thinned unevenly.
 * The bottom is eaten away by an alpha threshold that rises toward the hem,
 * giving real tattered silhouette instead of a straight cut.
 */
export function makeBannerTexture(seed, aniso) {
  const W = 256, H = 384;
  const canvas = makeCanvas(W, H);
  const ctx = canvas.getContext('2d');

  const img = ctx.createImageData(W, H);
  const d = img.data;
  const deep = rgb('#7e1f24');
  const cloth = rgb('#b8323a');
  const worn = rgb('#d46a52');
  const out = [0, 0, 0];

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const u = (x / W) * 6, v = (y / H) * 9;
      const mottle = tfbm2(u, v, 6, seed, 4);
      // Weave: two out-of-phase high-frequency bands, one per thread direction.
      const weave = 0.5 + 0.25 * Math.sin(x * 1.6) + 0.25 * Math.sin(y * 1.55);
      let t = clamp01(mottle * 0.85 + weave * 0.2);
      mixInto(out, deep, cloth, smoothstep(0.2, 0.7, t));
      mixInto(out, out, worn, smoothstep(0.72, 1.0, t) * 0.8);

      // sun-bleached along the top edge where it hangs over the rail
      const bleach = smoothstep(0.12, 0.0, y / H) * 0.35;
      mixInto(out, out, worn, bleach);

      const i = (y * W + x) * 4;
      d[i] = out[0];
      d[i + 1] = out[1];
      d[i + 2] = out[2];

      // Tatters: threshold rises toward the hem, plus vertical rips seeded
      // along the width so the fringe has long strands, not a soft fade.
      const hem = smoothstep(0.62, 1.0, y / H);
      const rip = tfbm2((x / W) * 14, (y / H) * 2.5, 14, seed + 3, 2);
      const holes = tfbm2(u * 2.2, v * 2.2, 6, seed + 51, 3);
      const eaten = hem * 1.35 * (0.35 + rip) + smoothstep(0.86, 0.95, holes) * 1.2;
      d[i + 3] = eaten > 0.62 ? 0 : 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  // --- the emblem, painted on top -----------------------------------------
  const cx = W * 0.5, cy = H * 0.36;
  const wob = (i) => (hash2i(i, seed, 13) - 0.5) * 7;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = 'rgba(232, 214, 168, 0.88)';
  ctx.fillStyle = 'rgba(232, 214, 168, 0.88)';

  ctx.lineWidth = 11;
  ctx.beginPath();                                    // torso
  ctx.moveTo(cx + wob(1), cy - 26 + wob(2));
  ctx.lineTo(cx + wob(3), cy + 34 + wob(4));
  ctx.stroke();
  ctx.beginPath();                                    // legs
  ctx.moveTo(cx + wob(5), cy + 32);
  ctx.lineTo(cx - 24 + wob(6), cy + 78 + wob(7));
  ctx.moveTo(cx + wob(8), cy + 32);
  ctx.lineTo(cx + 26 + wob(9), cy + 76 + wob(10));
  ctx.stroke();
  ctx.beginPath();                                    // arms, one raised
  ctx.moveTo(cx - 28 + wob(11), cy + 16 + wob(12));
  ctx.lineTo(cx + wob(13), cy - 12);
  ctx.lineTo(cx + 34 + wob(14), cy - 34 + wob(15));
  ctx.stroke();
  ctx.beginPath();                                    // head
  ctx.arc(cx + wob(16), cy - 44, 19, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = 'rgba(198, 156, 92, 0.92)';       // the holy stick itself
  ctx.lineWidth = 8;
  ctx.beginPath();
  ctx.moveTo(cx + 12 + wob(17), cy - 78 + wob(18));
  ctx.lineTo(cx + 58 + wob(19), cy - 4 + wob(20));
  ctx.stroke();

  // rays around the stick: the crowd clearly considers it divine
  ctx.strokeStyle = 'rgba(232, 214, 168, 0.4)';
  ctx.lineWidth = 4;
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 + 0.3;
    const rx = cx + 34, ry = cy - 42;
    ctx.beginPath();
    ctx.moveTo(rx + Math.cos(a) * 40, ry + Math.sin(a) * 40);
    ctx.lineTo(rx + Math.cos(a) * (56 + wob(30 + i)), ry + Math.sin(a) * (56 + wob(40 + i)));
    ctx.stroke();
  }

  const t = finish(canvas, { repeat: false, aniso });
  return t;
}

/** Soft teardrop flame sprite, drawn additively over the torch bowls. */
export function makeFlameTexture() {
  const S = 128;
  const canvas = makeCanvas(S, S);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(S, S);
  const d = img.data;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const nx = (x / S - 0.5) * 2;
      const ny = y / S;                     // 0 at top, 1 at bottom
      // Teardrop: the horizontal radius shrinks toward the tip, so the flame
      // silhouette is pointed rather than a lazy round blob.
      const width = 0.28 + 0.72 * Math.pow(ny, 0.7);
      const r = Math.abs(nx) / width;
      const vert = smoothstep(0.0, 0.16, ny) * smoothstep(1.02, 0.72, ny);
      const core = clamp01((1 - r * r) * vert);
      const a = Math.pow(core, 1.6);
      const hot = Math.pow(core, 4.5);
      const i = (y * S + x) * 4;
      d[i] = 255;
      d[i + 1] = lerp(120, 245, hot) | 0;
      d[i + 2] = lerp(30, 190, hot * hot) | 0;
      d[i + 3] = a * 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return finish(canvas, { repeat: false, aniso: 1 });
}

/**
 * Sky dome, equirectangular. Painted with gradients rather than per-pixel noise
 * because a 1024x512 fbm costs more than it's worth for something this soft.
 * Late-afternoon light: warm gold at the horizon climbing to a deep zenith, so
 * dark stone pillars silhouette cleanly against it.
 */
export function makeSkyTexture(rng) {
  const W = 1024, H = 512;
  const canvas = makeCanvas(W, H);
  const ctx = canvas.getContext('2d');

  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0.0, '#1f3f77');
  g.addColorStop(0.32, '#4b78b4');
  g.addColorStop(0.52, '#8fb3d6');
  g.addColorStop(0.62, '#d9c091');
  g.addColorStop(0.72, '#e9b071');
  g.addColorStop(1.0, '#8f6b45');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  // Sun: sits just above the horizon on one side, giving the whole arena a
  // dominant light direction the eye can read even before shadows do.
  const sx = W * 0.24, sy = H * 0.56;
  const sun = ctx.createRadialGradient(sx, sy, 0, sx, sy, 210);
  sun.addColorStop(0.0, 'rgba(255,244,214,0.95)');
  sun.addColorStop(0.12, 'rgba(255,214,150,0.7)');
  sun.addColorStop(0.45, 'rgba(255,180,110,0.22)');
  sun.addColorStop(1.0, 'rgba(255,170,100,0)');
  ctx.fillStyle = sun;
  ctx.fillRect(0, 0, W, H);

  // Cloud banks: stacks of soft ellipses, flattened and thickened near the
  // horizon so the perspective of a real sky is implied for free.
  for (let i = 0; i < 46; i++) {
    const cx = rng.range(0, W);
    const cy = rng.range(H * 0.12, H * 0.52);
    const band = (cy / H - 0.12) / 0.4;
    const w = rng.range(70, 230) * (0.6 + band);
    const h = w * rng.range(0.12, 0.3) * (1 - band * 0.45);
    const alpha = rng.range(0.05, 0.22) * (1 - band * 0.3);
    const warm = smoothstep(H * 0.2, H * 0.5, cy);
    const cg = ctx.createRadialGradient(cx, cy, 0, cx, cy, w);
    cg.addColorStop(0, `rgba(${255},${(245 - warm * 25) | 0},${(240 - warm * 60) | 0},${alpha})`);
    cg.addColorStop(1, 'rgba(255,240,230,0)');
    ctx.fillStyle = cg;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(1, h / w);
    ctx.beginPath();
    ctx.arc(0, 0, w, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  return finish(canvas, { repeat: false, aniso: 2 });
}
