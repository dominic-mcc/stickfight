import * as THREE from 'three';
import { fbm2, noise3, hash2i, clamp01, lerp, smoothstep, paveCell } from './noise.js';
import { mixHex, toward } from './geometry.js';

const _col = new THREE.Color();
const _col2 = new THREE.Color();
const _bank = [0, 0];

/**
 * The arena floor.
 *
 * `heightAt` is the single source of truth: the mesh is baked from it at init
 * and `WorldSystem.groundHeight()` queries the same function at runtime, so
 * feet can never disagree with what's drawn.
 *
 * The shape is tuned around one constraint — the fighting surface has to be
 * nearly flat or combat spacing stops reading, but a flat disc is dead to look
 * at. So relief is masked to almost nothing in the middle and ramps up hard
 * past 60% of the radius, where it becomes the bank the wall stands on.
 */
export class Terrain {
  /** Texture tiles per metre on the ground. Shared with the ground detail layer. */
  static GROUND_UV_SCALE = 1 / 5.6;

  /** The paved centre. Its map is authored pad-local, so both live here. */
  static MEDALLION_RADIUS = 2.75;

  /**
   * World metres covered by the paving map, edge to edge. Wide enough to hold
   * the rim at its most wobbled with margin to spare — the map is clamped, so
   * running out of it would smear the last texel across the kerb.
   */
  static MEDALLION_SPAN = 2.75 * 2.4;

  constructor({ radius, seed = 4141, rng }) {
    this.radius = radius;
    this.seed = seed;
    this.outerRadius = 132;

    // Scuff runs where fighters charge in and out of the middle. Precomputed so
    // wearAt stays a pure function.
    this.spokes = [];
    const n = 5;
    for (let i = 0; i < n; i++) {
      this.spokes.push((i / n) * Math.PI * 2 + rng.range(-0.35, 0.35));
    }
    // ring path radius, as a fraction of arena radius
    this.pathR = radius * 0.44;
  }

  /**
   * Wear mask, 0..1. 1 = bare packed dirt, 0 = untouched ground. Drives colour,
   * a slight depression in the height, and where grass refuses to grow.
   */
  wearAt(x, z) {
    const r = Math.hypot(x, z);
    const a = Math.atan2(z, x);

    // The middle is a churned bowl of dirt.
    const centre = Math.exp(-(r * r) / (2 * 3.2 * 3.2)) * 0.85;

    // The circling path. Its radius wobbles with angle, sampled on the unit
    // circle so the noise is inherently seamless at +-pi.
    const wob = (fbm2(Math.cos(a) * 2.3 + 8, Math.sin(a) * 2.3 + 8, this.seed + 3, 2) - 0.5) * 5.0;
    const dr = (r - (this.pathR + wob)) / 2.6;
    const ring = Math.exp(-dr * dr);

    let w = centre * 1.05 + ring * 0.9;

    for (let i = 0; i < this.spokes.length; i++) {
      let d = a - this.spokes[i];
      while (d > Math.PI) d -= Math.PI * 2;
      while (d < -Math.PI) d += Math.PI * 2;
      // narrow near the middle, spreading outward — the shape of an actual
      // trodden run rather than a wedge
      const width = 0.09 + 0.05 * (r / this.radius);
      w += Math.exp(-(d * d) / (2 * width * width)) * 0.55 * smoothstep(this.radius * 0.95, this.radius * 0.3, r);
    }

    // Blotch it hard, so no edge is mathematically clean and the worn ground
    // never saturates into one flat tone across the whole middle.
    w *= 0.42 + 1.05 * fbm2(x * 0.33, z * 0.33, this.seed + 11, 3);
    return clamp01(w);
  }

  /** Ground elevation in metres at a world xz. Cheap enough to call per-entity. */
  heightAt(x, z) {
    const R = this.radius;
    const r = Math.hypot(x, z);

    // Relief masked toward the rim: flat where you fight, broken where you look.
    const amt = 0.07 + 0.5 * smoothstep(R * 0.5, R * 1.02, r);
    let h = (fbm2(x * 0.058, z * 0.058, this.seed, 3) - 0.5) * 2 * amt;

    // Shallow dish. Only 9cm across 20m — invisible as a slope, but it makes
    // the arena read as a pit and pulls the eye to the middle. The +5cm bias
    // keeps the mean elevation of the fighting floor at roughly zero, so
    // anything that assumes a flat y=0 world is never more than a few
    // centimetres out.
    const dish = clamp01(1 - r / (R * 0.96));
    h += 0.05 - 0.09 * dish * dish;

    // Packed paths sit slightly below the ground either side of them.
    h -= this.wearAt(x, z) * 0.045;

    if (r > R * 0.98) {
      // The bank the wall stands on: rises fast, so from inside the pit the
      // pillars are backed by earth and the horizon is hidden.
      //
      // Its crest wanders in radius and height with azimuth, and that is not
      // decoration. A bank of constant profile presents a mathematically
      // circular crest to the key light, and a circular crest renders as a hard
      // pale ring running dead level across the whole frame — which is exactly
      // what the review called "a lighting transition rather than terrain". Two
      // noise lookups, evaluated only outside the play area, break the ring into
      // a skyline.
      this.bankAt(x / r, z / r, _bank);
      h += smoothstep(R * 0.98, _bank[0], r) * _bank[1];
      // Rolling country beyond, well past anywhere the player can reach.
      const far = smoothstep(R + 6, R + 62, r);
      h += far * (fbm2(x * 0.0145, z * 0.0145, this.seed + 9, 4) - 0.42) * 13;
    }
    return h;
  }

  /**
   * The outer bank's profile at one azimuth. `cx, cz` is the unit direction —
   * sampling on the unit circle keeps the result inherently seamless at ±pi,
   * where a visible join in the skyline would be unforgivable.
   *
   * `out[0]` = crest radius, `out[1]` = crest height above the arena floor.
   */
  bankAt(cx, cz, out) {
    const w = fbm2(cx * 2.15 + 41, cz * 2.15 + 41, this.seed + 53, 3);
    const w2 = fbm2(cx * 4.6 + 12, cz * 4.6 + 12, this.seed + 71, 2);
    out[0] = this.radius + 7.4 + (w - 0.5) * 9.6;     // ±4.8m of wander
    out[1] = 2.35 + w2 * 1.9;
    return out;
  }

  /** Surface normal via central differences. `out` is written, never allocated. */
  normalAt(x, z, out) {
    // A wide epsilon deliberately ignores fine noise: gameplay wants the slope
    // of the ground, not of the gravel on it.
    const e = 0.4;
    const hx = this.heightAt(x + e, z) - this.heightAt(x - e, z);
    const hz = this.heightAt(x, z + e) - this.heightAt(x, z - e);
    return out.set(-hx, 2 * e, -hz).normalize();
  }

  /**
   * Build the ground disc: concentric rings, dense across the fighting surface
   * and spreading out toward the horizon so one mesh covers everything from the
   * dirt under your feet to the hills 130m away.
   */
  build(makeMat, textures) {
    const R = this.radius;
    const SEG = 96;
    const radii = [];
    // 0..R — the part anyone will ever stand on, ~0.45m resolution
    const inner = 46;
    for (let i = 0; i <= inner; i++) {
      const t = i / inner;
      radii.push(R * Math.pow(t, 0.92));
    }
    // R..R+16 — the bank. Its crest wanders out as far as R+12, and a crest
    // sampled coarsely is a crest that renders as a crease.
    for (let i = 1; i <= 16; i++) radii.push(R + i);
    // out to the horizon, exponentially coarser
    for (let i = 1; i <= 14; i++) {
      const t = i / 14;
      radii.push(R + 16 + (this.outerRadius - R - 16) * Math.pow(t, 1.9));
    }

    const rows = radii.length;
    const cols = SEG + 1;
    const count = rows * cols;
    const position = new Float32Array(count * 3);
    const normal = new Float32Array(count * 3);
    const uv = new Float32Array(count * 2);
    const color = new Float32Array(count * 3);
    const index = [];

    const nrm = new THREE.Vector3();
    const UV_SCALE = Terrain.GROUND_UV_SCALE;

    for (let ri = 0; ri < rows; ri++) {
      const r = radii[ri];
      for (let ci = 0; ci < cols; ci++) {
        const a = (ci / SEG) * Math.PI * 2;
        const x = Math.cos(a) * r;
        const z = Math.sin(a) * r;
        const y = this.heightAt(x, z);
        const i = ri * cols + ci;

        position[i * 3] = x;
        position[i * 3 + 1] = y;
        position[i * 3 + 2] = z;

        this.normalAt(x, z, nrm);
        normal[i * 3] = nrm.x;
        normal[i * 3 + 1] = nrm.y;
        normal[i * 3 + 2] = nrm.z;

        uv[i * 2] = x * UV_SCALE;
        uv[i * 2 + 1] = z * UV_SCALE;

        this.#groundColour(x, z, r, _col);
        color[i * 3] = _col.r;
        color[i * 3 + 1] = _col.g;
        color[i * 3 + 2] = _col.b;
      }
    }

    for (let ri = 0; ri < rows - 1; ri++) {
      for (let ci = 0; ci < SEG; ci++) {
        const a = ri * cols + ci;   // inner ring
        const b = a + cols;         // outer ring
        // Counter-clockwise seen from above: with +x/+z winding the naive
        // order faces the triangles at the floor and the whole disc culls away.
        index.push(a, a + 1, b, a + 1, b + 1, b);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(position, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setAttribute('color', new THREE.BufferAttribute(color, 3));
    geo.setIndex(index);
    geo.computeBoundingSphere();

    const mat = makeMat({ color: '#ffffff', roughness: 0.97, metalness: 0.0, rim: 0.3, band: 0.15 });
    mat.vertexColors = true;
    if (textures?.map) mat.map = textures.map;
    if (textures?.normalMap) {
      mat.normalMap = textures.normalMap;
      if (mat.normalScale) mat.normalScale.set(0.42, 0.42);
    }
    mat.needsUpdate = true;

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'arenaGround';
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();

    this.mesh = mesh;
    this.material = mat;
    this.colorAttr = geo.attributes.color;
    // Anything whose vertex colours describe *ground* gets the baked contact
    // shadows multiplied into it, or props end up casting onto the dirt and
    // straight across the puddle lying next to them.
    this.shadeTargets = [{ pos: geo.attributes.position, col: geo.attributes.color }];
    return mesh;
  }

  /**
   * The ground detail layer: fifty-odd flat patches of *other* ground laid into
   * the dirt — damp hollows, dust drifts, gravel spreads, scorch marks, and
   * ruts worn along the fighting lines.
   *
   * This is the answer to the single biggest complaint about the arena: large
   * open stretches of floor reading as one plain warm brown. The floor is 60%
   * of every frame, and it had detail at half a metre (the albedo tile) and at
   * ten metres (the wear field) and nothing at all in between — no *features*,
   * only gradients. Gradients are what a plane looks like.
   *
   * Every patch is baked into world space in one buffer rather than instanced,
   * and that is the whole trick: it lets each rim vertex be painted with the
   * exact colour `#groundColour` would have produced at that point, so the
   * patch has no findable edge. It is not an object lying on the ground, it is
   * a region of the ground that happens to be a different colour. Fifty-six
   * triangles each, one draw call for the lot.
   */
  buildDetail(makeMat, rng, textures, blocked) {
    const R = this.radius;
    const pad = this.medallionRadius ?? 2.75;
    const COLS = 14;
    const RINGS = 3;

    // kind: [ inner colour, rim-warmth colour, lift, size range, chance ]
    const KINDS = [
      // Damp, near-black earth where water sits. The floor's biggest problem
      // under a bright key is that it owns no dark at all.
      { col: '#33291c', accent: '#4a3a24', lift: 0.014, dome: 0.2, min: 1.1, max: 2.9, w: 0.30 },
      // Pale wind-drifted dust, piled and domed. Kept a step under the sunlit
      // dirt around it: pushed to the value of actual sand it stops reading as
      // a drift and starts reading as a light leak on the floor.
      { col: '#b8975f', accent: '#cfb684', lift: 0.05, dome: 0.85, min: 0.8, max: 2.1, w: 0.24 },
      // Gravel spreads: mid value, but the rock instances scattered over them
      // are what make them read as coarse.
      { col: '#8a7454', accent: '#a89170', lift: 0.03, dome: 0.7, min: 0.7, max: 1.7, w: 0.20 },
      // Old fire scars. Small, very dark, high contrast — the arena has torches
      // and a history, and one black smudge does more than ten brown ones.
      { col: '#2a2420', accent: '#5c4a38', lift: 0.012, dome: 0.15, min: 0.5, max: 1.1, w: 0.12 },
      // Bare packed clay, bleached and cracked.
      { col: '#b98f57', accent: '#d6b384', lift: 0.028, dome: 0.55, min: 0.9, max: 2.2, w: 0.14 },
    ];
    let wTotal = 0;
    for (const k of KINDS) wTotal += k.w;

    const patches = [];
    const tryAdd = (x, z, kind, sx, sz, yaw) => {
      if (blocked && blocked(x, z)) return false;
      const rr = Math.hypot(x, z);
      if (rr < pad * 1.15 || rr > R - 1.0) return false;
      for (let i = 0; i < patches.length; i++) {
        const p = patches[i];
        const dx = x - p.x, dz = z - p.z;
        const lim = (Math.max(sx, sz) + Math.max(p.sx, p.sz)) * 0.72;
        if (dx * dx + dz * dz < lim * lim) return false;
      }
      patches.push({ x, z, kind, sx, sz, yaw });
      return true;
    };

    // Ruts first: elongated scuffs running along the trodden spokes, which is
    // where a floor that is genuinely fought over would actually be worn.
    for (let i = 0; i < this.spokes.length * 3; i++) {
      const a = this.spokes[i % this.spokes.length] + rng.range(-0.16, 0.16);
      const rr = rng.range(pad * 1.6, R * 0.82);
      const x = Math.cos(a) * rr + rng.range(-0.5, 0.5);
      const z = Math.sin(a) * rr + rng.range(-0.5, 0.5);
      const len = rng.range(1.6, 3.4);
      tryAdd(x, z, KINDS[rng.chance(0.55) ? 0 : 4], len, len * rng.range(0.22, 0.36), a);
    }

    // Then the general scatter, dart-thrown against the patches already down.
    for (let i = 0; i < 190; i++) {
      let pick = rng.next() * wTotal, kind = KINDS[0];
      for (const k of KINDS) { pick -= k.w; if (pick <= 0) { kind = k; break; } }
      const a = rng.range(0, Math.PI * 2);
      // sqrt keeps the density even in area rather than piling everything in
      // the middle, which a uniform radius would do.
      const rr = Math.sqrt(rng.next()) * (R - 1.4);
      const s = rng.range(kind.min, kind.max);
      tryAdd(Math.cos(a) * rr, Math.sin(a) * rr, kind,
        s, s * rng.range(0.62, 1.0), rng.range(0, Math.PI * 2));
    }

    const count = patches.length * RINGS * COLS;
    const position = new Float32Array(count * 3);
    const uv = new Float32Array(count * 2);
    const color = new Float32Array(count * 3);
    const index = [];
    const UV = Terrain.GROUND_UV_SCALE;
    let v = 0;

    for (const p of patches) {
      const k = p.kind;
      const ca = Math.cos(p.yaw), sa = Math.sin(p.yaw);
      // Three sine terms give a lobed, hand-torn outline. A patch whose rim is
      // an ellipse reads as a decal every single time.
      const p1 = rng.range(0, 6.28), p2 = rng.range(0, 6.28), p3 = rng.range(0, 6.28);
      const wob = (a) => 1 + 0.26 * Math.sin(a * 2 + p1) + 0.15 * Math.sin(a * 3 + p2) + 0.09 * Math.sin(a * 5 + p3);
      const base = v;

      for (let ri = 0; ri < RINGS; ri++) {
        const t = ri / (RINGS - 1);
        for (let ci = 0; ci < COLS; ci++) {
          const a = (ci / COLS) * Math.PI * 2;
          const rad = wob(a) * t * 0.5;
          const lx = Math.cos(a) * rad * p.sx;
          const lz = Math.sin(a) * rad * p.sz;
          const x = p.x + lx * ca - lz * sa;
          const z = p.z + lx * sa + lz * ca;
          const i = v++;

          // Domed toward the middle, dying to a 1.2cm lip at the rim — enough
          // to clear the ground mesh's linear interpolation, far too little to
          // cast a step shadow.
          const lift = 0.012 + k.lift * (1 - t * t) * k.dome;
          position[i * 3] = x;
          position[i * 3 + 1] = this.heightAt(x, z) + lift;
          position[i * 3 + 2] = z;
          uv[i * 2] = x * UV;
          uv[i * 2 + 1] = z * UV;

          const n = noise3(x * 1.3, 0, z * 1.3, 205);
          mixHex(k.col, k.accent, n, _col);
          _col.multiplyScalar(lerp(0.82, 1.14, fbm2(x * 2.2, z * 2.2, 233, 2)));
          // The rim *is* the ground. Sampling the ground's own colour function
          // means there is no join to find, only a material that changes.
          this.#groundColour(x, z, Math.hypot(x, z), _col2);
          _col.lerp(_col2, smoothstep(0.42, 1.0, t));
          color[i * 3] = _col.r;
          color[i * 3 + 1] = _col.g;
          color[i * 3 + 2] = _col.b;
        }
      }

      for (let ri = 0; ri < RINGS - 1; ri++) {
        for (let ci = 0; ci < COLS; ci++) {
          const n = (ci + 1) % COLS;
          const a0 = base + ri * COLS + ci;
          const a1 = base + ri * COLS + n;
          const b0 = a0 + COLS;
          const b1 = a1 + COLS;
          index.push(a0, a1, b0, a1, b1, b0);
        }
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(position, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setAttribute('color', new THREE.BufferAttribute(color, 3));
    geo.setIndex(index);
    geo.computeVertexNormals();
    geo.computeBoundingSphere();

    const mat = makeMat({ color: '#ffffff', roughness: 0.97, metalness: 0.0, rim: 0.2, band: 0.12 });
    mat.vertexColors = true;
    if (textures?.map) mat.map = textures.map;
    if (textures?.normalMap) {
      mat.normalMap = textures.normalMap;
      if (mat.normalScale) mat.normalScale.set(0.4, 0.4);
    }
    // Belt and braces against the dirt poking through: the lip already clears
    // the ground mesh, but a depth bias costs nothing and a flickering puddle
    // would be the most obvious bug in the arena.
    mat.polygonOffset = true;
    mat.polygonOffsetFactor = -2;
    mat.polygonOffsetUnits = -2;
    mat.needsUpdate = true;

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'groundDetail';
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();

    this.detailMesh = mesh;
    this.detailMaterial = mat;
    this.detailPatches = patches;
    this.shadeTargets.push({ pos: geo.attributes.position, col: geo.attributes.color });
    return mesh;
  }

  #groundColour(x, z, r, out) {
    const R = this.radius;
    const macro = fbm2(x * 0.09, z * 0.09, this.seed + 21, 3);
    const patch = fbm2(x * 0.31, z * 0.31, this.seed + 44, 2);
    const wear = this.wearAt(x, z);

    // Untrodden ground is olive-dry; between the paths it turns to bare earth.
    // Everything here is authored for a bright warm key: high chroma, warm bias
    // even in the shadow tones, because a neutral ground under a warm sun and a
    // cool sky ends up reading as slate.
    mixHex('#4f6b22', '#8f6330', clamp01(macro * 1.35 - 0.16), out);
    // Damp, near-black earth in the hollows. The arena floor's biggest problem
    // under a bright key is that it has no *dark* — a mid-value orange plane
    // from wall to wall reads as a texture swatch however nicely it is mottled.
    toward(out, '#382f21', smoothstep(0.44, 0.84, patch) * 0.9);
    toward(out, '#a9793d', wear * 0.86);                            // packed dust on the paths
    toward(out, '#c69a58', clamp01(wear - 0.55) * 0.42);            // bone-dry core

    // A mid-scale cool mottle. The dirt has plenty of variation at 0.5m (the
    // texture) and at 10m (the wear field) but almost nothing in between, and
    // 2-4m is exactly the scale the eye travels over while the player runs.
    toward(out, '#6c5b41', smoothstep(0.36, 0.72, fbm2(x * 0.19, z * 0.19, this.seed + 77, 2)) * 0.38);

    // The duelling ring: a band of ochre someone marked the pit out with, worn
    // through in the middle where it is walked. Together with the flagstone
    // centre it gives the floor a concentric composition — the eye lands on the
    // middle and the ring tells it how big the fight is.
    const mark = Math.exp(-((r - 5.4) * (r - 5.4)) / 0.34)
      - Math.exp(-((r - 5.4) * (r - 5.4)) / 0.06) * 0.55;
    toward(out, '#9c5427', clamp01(mark) * 0.52 * (1 - wear * 0.35));

    // Metre-scale tonal mottling. Without it the floor reads as one flat
    // colour between the texture detail and the arena-scale gradients — there
    // is nothing in the 1-3m band, which is exactly the scale a player's eye
    // travels over while moving.
    out.multiplyScalar(lerp(0.72, 1.16, fbm2(x * 0.52, z * 0.52, this.seed + 63, 2)));
    // And a second, wider octave — 8m blotches. Without something at this scale
    // the whole fighting floor sits at one value and the eye has nothing to
    // travel across while the player runs.
    out.multiplyScalar(lerp(0.80, 1.12, fbm2(x * 0.13, z * 0.13, this.seed + 91, 2)));
    // A third, at ~0.9m — right at the mesh's sampling limit and deliberately
    // so. The floor is most of every frame, and between the albedo tile (half a
    // metre) and the blotches above (two metres) there was a gap the eye reads
    // as smooth plastic whenever the camera drops toward the dirt.
    out.multiplyScalar(lerp(0.87, 1.13, fbm2(x * 1.12, z * 1.12, this.seed + 29, 2)));

    // A painted vignette. The floor is lightest under the fight and falls away
    // toward the wall, so the composition has a centre before a single light is
    // switched on — this is doing the job an SSAO pass would, for free.
    // Dry grass creeping in from the edges, so the ochre pit hands over to the
    // green country instead of butting against it.
    toward(out, '#7c8a2e', smoothstep(R * 0.55, R * 1.0, r) * 0.34 * (1 - wear * 0.8));

    const vig = smoothstep(R + 1.5, R * 0.42, r);
    // Darkening by multiply alone walks a warm brown straight to slate, because
    // once the key falls off the only light left on it is a cool sky fill. That
    // is why the outer half of the floor read as a grey-blue band. Fold a warm
    // shadow tint in as the vignette falls, and the falloff reads as shade on
    // dirt instead of as a second material.
    toward(out, '#54331c', (1 - vig) * 0.32);
    out.multiplyScalar(lerp(0.74, 1.04, vig));

    // Beyond the wall it is pasture, and it turns green fast. That contrast is
    // load-bearing: an ochre pit ringed by green country reads as a *place*
    // carved out of a landscape, whereas ochre running to the horizon reads as
    // one enormous desert with a fence in it.
    if (r > R - 4) {
      // Where dirt hands over to grass is pushed about by noise. A clean
      // circular hand-off is the other half of why this edge read as a lighting
      // seam: even with the crest broken, a perfectly concentric colour ring
      // still draws a level line across the frame.
      const edge = (fbm2(x * 0.075, z * 0.075, this.seed + 151, 3) - 0.5) * 9.5;
      const far = smoothstep(R - 3 + edge, R + 15 + edge, r);
      toward(out, '#4d6b28', far * 0.86);
      toward(out, '#6f8a44', smoothstep(R + 10, R + 55, r) * 0.5);

      // The crest itself, painted down. The slope that climbs out of the pit
      // turns its face straight into the key light and flares; the far side
      // falls away from it. Real ground does that too, but not in a band of
      // even width, so the correction follows the same wandering crest the
      // geometry uses.
      this.bankAt(x / (r || 1), z / (r || 1), _bank);
      const d = (r - _bank[0]) / 5.6;
      const crest = Math.exp(-d * d);
      out.multiplyScalar(lerp(1, 0.7, crest));
      // Sun-parched grass along the top of the bank, broken up so it can never
      // close into a ring of its own.
      toward(out, '#a99b52', crest * 0.55
        * clamp01(fbm2(x * 0.14, z * 0.14, this.seed + 167, 3) * 1.7 - 0.35));

      // Copses, hollows and sun on the open pasture. Without a large-scale
      // break-up the country outside the wall is one flat green band and reads
      // as a golf course rather than as distance.
      const past = fbm2(x * 0.033, z * 0.033, this.seed + 137, 3);
      toward(out, '#2b431c', clamp01(past * 1.6 - 0.5) * far * 1.0);
      toward(out, '#93a552', clamp01(0.55 - past * 1.4) * far * 0.55);
      toward(out, '#9db0a4', smoothstep(R + 34, this.outerRadius, r) * 0.72);  // aerial haze
    }
  }

  /**
   * Multiply baked contact shadows into the ground under placed objects. Called
   * once, after scatter — a cheap stand-in for the ambient occlusion the
   * renderer can't afford, and the single biggest thing that stops props
   * looking like stickers floating on the dirt.
   */
  bakeContactShadows(occluders) {
    for (const target of this.shadeTargets) {
      const pos = target.pos;
      const col = target.col;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i), z = pos.getZ(i);
        let shade = 1;
        for (let k = 0; k < occluders.length; k++) {
          const o = occluders[k];
          const dx = x - o.x, dz = z - o.z;
          const d = Math.sqrt(dx * dx + dz * dz);
          if (d < o.r) shade *= lerp(1 - o.s, 1, smoothstep(o.r * 0.3, o.r, d));
        }
        if (shade < 0.999) {
          col.setXYZ(i, col.getX(i) * shade, col.getY(i) * shade, col.getZ(i) * shade);
        }
      }
      col.needsUpdate = true;
    }
  }

  /**
   * The focal centre: a worn stone pad, paved flush into the dirt.
   *
   * Two rewrites got this here. Version one was four rings of pale grey
   * cylinders reaching 4m out and it read exactly as what it was — bright plates
   * scattered on the ground, the loudest thing in the frame. Version two shrank
   * and warmed them, and they still read as *plates*, because separate convex
   * solids with dirt visible between them will always read as objects lying on a
   * surface no matter what colour you paint them.
   *
   * So this is not solids at all. It is one continuous disc of ground, lifted
   * two centimetres, cut into paving by a cellular field in the vertex colours,
   * with per-slab height offsets so the surface is genuinely uneven, an
   * irregular rim that dives below the dirt, and an outer band that lerps into
   * the exact colour `#groundColour` would have produced at that point — so the
   * join between paving and dirt cannot be located.
   *
   * It reads as floor. That is the entire brief.
   */
  buildMedallion(makeMat, rng, pavingTextures) {
    // The joints no longer live in the mesh — they are cut into the paving
    // normal map, where a texel can actually resolve four centimetres. What the
    // geometry still owns is the *per-slab height step*, which is decimetre
    // scale and which a normal map can never fake, because a fake step doesn't
    // change the silhouette where the pad meets the dirt. That division of
    // labour is what let the vertex count come down by a third and the joints
    // get sharper at the same time.
    const COLS = 160;
    const ROWS = 38;
    const baseR = Terrain.MEDALLION_RADIUS;
    const span = Terrain.MEDALLION_SPAN;
    this.medallionRadius = baseR;

    // Rim wobble: a perfect circle of paving in a hand-made arena is the one
    // shape that could only have come out of a for-loop.
    const w1 = rng.range(0, 6.28), w2 = rng.range(0, 6.28), w3 = rng.range(0, 6.28);
    const rimAt = (a) => baseR * (1
      + 0.085 * Math.sin(a * 2 + w1)
      + 0.055 * Math.sin(a * 3 + w2)
      + 0.035 * Math.sin(a * 5 + w3));

    const count = ROWS * COLS;
    const position = new Float32Array(count * 3);
    const uv = new Float32Array(count * 2);
    const color = new Float32Array(count * 3);
    const index = [];
    const cell = [0, 0, 0];

    for (let ri = 0; ri < ROWS; ri++) {
      const t = ri / (ROWS - 1);
      for (let ci = 0; ci < COLS; ci++) {
        const a = (ci / COLS) * Math.PI * 2;
        const r = rimAt(a) * Math.pow(t, 0.88);
        const x = Math.cos(a) * r, z = Math.sin(a) * r;
        paveCell(x, z, cell);

        // Proud in the middle, diving under the dirt at the rim. The buried lip
        // is what makes the edge disappear instead of casting a tile shadow.
        // Slabs are individually seated: some sit 2cm proud of their neighbour,
        // some have sunk. That step is the whole reason this is geometry.
        const slab = (cell[2] - 0.5) * 0.05;
        const lift = 0.032 + slab * (1 - smoothstep(0.7, 1.0, t))
          - 0.14 * smoothstep(0.78, 1.0, t);
        const i = ri * COLS + ci;
        position[i * 3] = x;
        position[i * 3 + 1] = this.heightAt(x, z) + lift;
        position[i * 3 + 2] = z;
        // Pad-local UV, clamped. The paving is authored once for one object; it
        // has no business tiling.
        uv[i * 2] = x / span + 0.5;
        uv[i * 2 + 1] = z / span + 0.5;

        this.#paveColour(x, z, r, t, cell, _col);
        color[i * 3] = _col.r;
        color[i * 3 + 1] = _col.g;
        color[i * 3 + 2] = _col.b;
      }
    }

    for (let ri = 0; ri < ROWS - 1; ri++) {
      for (let ci = 0; ci < COLS; ci++) {
        const n = (ci + 1) % COLS;               // wraps: no seam at +-pi
        const a0 = ri * COLS + ci;
        const b0 = a0 + COLS;
        index.push(a0, a0 - ci + n, b0, a0 - ci + n, b0 - ci + n, b0);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(position, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setAttribute('color', new THREE.BufferAttribute(color, 3));
    geo.setIndex(index);
    // Normals from the real surface, so the per-slab height steps catch the key
    // light and the paving has physical relief rather than painted-on joints.
    geo.computeVertexNormals();
    geo.computeBoundingSphere();

    // No rim term and almost no banding: this is floor. A Fresnel on a
    // horizontal surface fires at every grazing angle and lights the whole pad
    // up like wet plastic — which is how it went blue in the first place.
    const mat = makeMat({
      color: '#ffffff', roughness: 0.97, metalness: 0.0,
      rim: 0.08, rimColor: '#ffd9a8', band: 0.1,
    });
    mat.vertexColors = true;
    if (pavingTextures?.map) mat.map = pavingTextures.map;
    if (pavingTextures?.normalMap) {
      mat.normalMap = pavingTextures.normalMap;
      // Strong, but short of full: the joints are the only thing this map is
      // for, and at 1.0 the grooves shade so hard they read as gaps.
      if (mat.normalScale) mat.normalScale.set(0.78, 0.78);
    }
    mat.needsUpdate = true;

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'arenaMedallion';
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    this.medallion = mesh;
    this.medallionMaterial = mat;
    return mesh;
  }

  #paveColour(x, z, r, t, cell, out) {
    // Pale dressed limestone against warm dirt. Getting this balance right took
    // three passes in both directions: too light and it is a bright plate, too
    // close to the dirt and the arena loses its centre entirely and the pad
    // becomes a smudge you cannot see. What it wants is to be *lighter and less
    // saturated* than the ground while staying in the same warm family — a
    // material change, read as value and chroma, never as hue.
    // Warm limestone, not grey. It sits in an ochre pit under a low gold sun,
    // and a neutral stone in that context reads as cold blue the moment the sky
    // fill touches it — the pad has to be lighter and less saturated than the
    // dirt while staying in the same warm family. A material change, read as
    // value and chroma; never as hue.
    mixHex('#7a6a4a', '#bfa87c', cell[2], out);
    toward(out, '#a88f63', clamp01(noise3(x * 2.4, 0, z * 2.4, 12) * 1.3 - 0.22) * 0.7);
    // Per-slab weathering, so no two courses share a face.
    out.multiplyScalar(lerp(0.84, 1.06, hash2i(Math.round(cell[2] * 9973), 7, 31)));
    // A thousand boots have polished the middle to bone. Kept light: pushed
    // harder it flattens every slab in the centre to one tone and the pad goes
    // back to being a blob.
    toward(out, '#cfbb92', smoothstep(1.8, 0.2, r) * 0.24);
    // Kerb: the outermost course is a darker, rougher stone set on edge. That
    // dark ring is what gives the pad an outline, and an outline is the whole
    // difference between "the centre of the arena" and "a light patch".
    toward(out, '#5f4e37', smoothstep(0.6, 0.9, t) * 0.85);
    // The joints used to be painted here as well, and that was the other half
    // of the "quilted" problem: a joint drawn at both vertex and texel scale
    // reads as a wide soft smear with a thin dark line down the middle of it.
    // The map owns the joint now. This function owns the composition — kerb,
    // polish, and the hand-off to the dirt.
    //
    // And the whole pad sits a step under the sunlit dust around it. It is the
    // focal centre; it does not need to be the brightest thing in the frame,
    // and if it is, it starts competing with the player standing on it.
    out.multiplyScalar(0.84);
    // Fine wear so no two slabs share a surface.
    out.multiplyScalar(lerp(0.9, 1.08, noise3(x * 5.5, 0, z * 5.5, 44)));
    // Dissolve into the dirt, and start it early. Sampling the ground's own
    // colour function means the outer band is *literally* the ground, so there
    // is no join to find — but only if the band is wide enough to be a
    // gradient. Held to the last 14% of the radius it was a gradient two
    // vertices deep, which is an edge.
    this.#groundColour(x, z, r, _col2);
    out.lerp(_col2, smoothstep(0.74, 0.99, t));
  }

  dispose() {
    this.mesh?.geometry.dispose();
    this.material?.dispose();
    this.medallion?.geometry.dispose();
    this.medallionMaterial?.dispose();
    this.detailMesh?.geometry.dispose();
    this.detailMaterial?.dispose();
  }
}
