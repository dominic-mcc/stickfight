import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { hash3i, noise3, clamp01, lerp, smoothstep } from './noise.js';

/**
 * Every mesh in the arena is built here. No external models, by design: a
 * silhouette you can tune as a number is worth more than one you have to
 * re-export, and the whole world stays a few kilobytes of code.
 *
 * Conventions used throughout:
 *  - props stand on their origin (feet at y=0), so placing them is `pos.y = groundHeight`.
 *  - every returned geometry carries position/normal/uv/color, which is what
 *    `mergeGeometries` needs and what the shared material expects.
 */

const _m4 = new THREE.Matrix4();
const _e = new THREE.Euler();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _c2 = new THREE.Color();

/** Position/rotate/scale a geometry in place. Rotation is XYZ euler, radians. */
export function xform(geo, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = sx, sz = sx) {
  _e.set(rx, ry, rz);
  _q.setFromEuler(_e);
  _v.set(x, y, z);
  _s.set(sx, sy, sz);
  _m4.compose(_v, _q, _s);
  geo.applyMatrix4(_m4);
  return geo;
}

/**
 * Write a per-vertex colour. `fn(x, y, z, out)` fills `out` (a THREE.Color).
 * Colours are authored in sRGB and go through Color.set, so three's colour
 * management linearises them exactly like a material colour.
 */
export function paint(geo, fn) {
  const pos = geo.attributes.position;
  const n = pos.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    fn(pos.getX(i), pos.getY(i), pos.getZ(i), _c, i);
    arr[i * 3] = _c.r;
    arr[i * 3 + 1] = _c.g;
    arr[i * 3 + 2] = _c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return geo;
}

/**
 * Like `paint`, but the callback also receives the vertex normal.
 *
 * This is what lets the unlit backdrop have form. Distant trees are drawn with
 * MeshBasicMaterial (no lights, no shadow, one draw call for two hundred of
 * them) — so if the colour is a flat vertical gradient they read as cardboard
 * cut-outs, which is exactly what the review called them. Baking a Lambert term
 * against the sun vector into the vertex colour costs nothing at runtime and
 * gives every cone a lit face and a shadow face.
 */
export function paintN(geo, fn) {
  const pos = geo.attributes.position;
  const nrm = geo.attributes.normal;
  const n = pos.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    fn(
      pos.getX(i), pos.getY(i), pos.getZ(i),
      nrm ? nrm.getX(i) : 0, nrm ? nrm.getY(i) : 1, nrm ? nrm.getZ(i) : 0,
      _c, i,
    );
    arr[i * 3] = _c.r;
    arr[i * 3 + 1] = _c.g;
    arr[i * 3 + 2] = _c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return geo;
}

/** sRGB gradient helper for paint callbacks. */
export function mixHex(a, b, t, out) {
  out.set(a);
  _c2.set(b);
  return out.lerp(_c2, clamp01(t));
}

/** Blend an already-computed colour further toward `hex`, in place. */
export function toward(out, hex, t) {
  _c2.set(hex);
  return out.lerp(_c2, clamp01(t));
}

/**
 * Displace vertices by noise keyed on their *original* position. Keying on
 * position rather than index is the trick that keeps welded seams welded:
 * duplicated verts (cylinder seam, cap rings) hash identically and move
 * together, so nothing tears open.
 */
export function roughen(geo, amp, freq, seed) {
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const d = (noise3(x * freq, y * freq, z * freq, seed) - 0.5) * 2 * amp;
    const len = Math.hypot(x, z) || 1e-5;
    pos.setXYZ(i, x + (x / len) * d, y + d * 0.35, z + (z / len) * d);
  }
  pos.needsUpdate = true;
  return geo;
}

/** Faceted stone/wood look: split shared verts so lighting reads chunky planes. */
export function facet(geo) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  g.computeVertexNormals();
  if (g !== geo) geo.dispose();
  return g;
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

/** A fat-bellied barrel: lathed staves plus three iron hoops. */
export function barrelGeo(rng) {
  const h = rng.range(0.86, 0.98);
  const bulge = rng.range(1.02, 1.12);
  const pts = [];
  const prof = [
    [0.001, 0.00], [0.285, 0.00], [0.288, 0.03], [0.335, 0.14],
    [0.368, 0.34], [0.372, 0.52], [0.352, 0.70], [0.315, 0.88],
    [0.288, 1.00], [0.001, 1.00],
  ];
  for (const [r, t] of prof) pts.push(new THREE.Vector2(r * bulge, t * h));
  const body = new THREE.LatheGeometry(pts, 14);
  paint(body, (x, y, z, out) => {
    // Stave-to-stave tone variation, plus grime collecting at the base.
    const ang = Math.atan2(z, x);
    const stave = hash3i(Math.round(ang * 6), 0, 0, 7) * 0.35;
    mixHex('#8a5a30', '#c08a4e', 0.25 + stave + y * 0.25, out);
    out.multiplyScalar(lerp(0.62, 1.0, smoothstep(0.0, 0.3, y / h)));
  });

  const parts = [body];
  for (const [ty, tr] of [[0.10, 0.315], [0.5, 0.378], [0.90, 0.31]]) {
    const hoop = new THREE.TorusGeometry(tr * bulge + 0.012, 0.024, 4, 14);
    xform(hoop, 0, ty * h, 0, Math.PI / 2, 0, 0);
    paint(hoop, (x, y, z, out) => {
      mixHex('#2e2a26', '#6b6157', hash3i(Math.round(x * 20), Math.round(z * 20), 0, 3), out);
    });
    parts.push(hoop);
  }
  return mergeGeometries(parts, false);
}

/** Slatted crate: an inset body wrapped in twelve edge beams. */
export function crateGeo(rng) {
  const s = rng.range(0.66, 0.84);
  const t = 0.078 * (s / 0.75);
  const half = s * 0.5;
  const parts = [];

  const body = new THREE.BoxGeometry(s * 0.93, s * 0.93, s * 0.93);
  xform(body, 0, half, 0);
  paint(body, (x, y, z, out) => {
    const grain = hash3i(Math.round(x * 14), Math.round(y * 14), Math.round(z * 14), 11);
    mixHex('#6d4526', '#9c6a3a', 0.25 + grain * 0.6, out);
  });
  parts.push(body);

  // 12 cube edges: 4 per axis direction.
  const edges = [];
  for (const a of [-1, 1]) for (const b of [-1, 1]) {
    edges.push([0, a * half, b * half, s, t, t]);      // along X
    edges.push([a * half, 0, b * half, t, s, t]);      // along Y
    edges.push([a * half, b * half, 0, t, t, s]);      // along Z
  }
  for (const [x, y, z, sx, sy, sz] of edges) {
    const beam = new THREE.BoxGeometry(sx, sy, sz);
    xform(beam, x, y + half, z);
    paint(beam, (px, py, pz, out) => {
      mixHex('#4d3018', '#7d5730', hash3i(Math.round(px * 9), Math.round(py * 9), Math.round(pz * 9), 5) * 0.9, out);
    });
    parts.push(beam);
  }
  return mergeGeometries(parts, false);
}

/**
 * A round hay bale lying on its side — deliberately a cylinder on its axis so
 * that when something hits it, it rolls. Comedy needs the follow-through.
 */
export function hayGeo(rng) {
  const r = rng.range(0.40, 0.48);
  const len = rng.range(0.86, 1.02);
  const body = new THREE.CylinderGeometry(r, r, len, 12, 3);
  xform(body, 0, 0, 0, 0, 0, Math.PI / 2);
  roughen(body, 0.035, 6.0, 21);
  paint(body, (x, y, z, out) => {
    const straw = noise3(x * 9, y * 22, z * 22, 4);
    mixHex('#9e7c2e', '#e0c266', 0.2 + straw * 0.9, out);
    // The cut ends are darker and shadowed; the rolled surface catches light.
    out.multiplyScalar(lerp(1.0, 0.68, smoothstep(len * 0.36, len * 0.5, Math.abs(x))));
  });

  const parts = [body];
  for (const bx of [-len * 0.26, len * 0.26]) {
    const rope = new THREE.TorusGeometry(r + 0.012, 0.022, 4, 12);
    xform(rope, bx, 0, 0, 0, Math.PI / 2, 0);
    paint(rope, (x, y, z, out) => mixHex('#3f2f1c', '#6a5231', hash3i(Math.round(y * 20), Math.round(z * 20), 0, 8), out));
    parts.push(rope);
  }
  const merged = mergeGeometries(parts, false);
  xform(merged, 0, r, 0);          // rest on the ground
  return merged;
}

/** A stick. There are a great many of these, and all of them are broken. */
export function stickGeo(rng) {
  const len = rng.range(0.5, 0.95);
  const g = new THREE.CylinderGeometry(0.016, 0.028, len, 5, 4);
  const pos = g.attributes.position;
  const bend = rng.range(-0.16, 0.16);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const t = (y + len * 0.5) / len;
    // Splintered top: the last 12% frays inward and sideways.
    const spl = smoothstep(0.86, 1.0, t);
    const k = 1 - spl * 0.75;
    const jag = (hash3i(Math.round(x * 60), Math.round(z * 60), 0, 33) - 0.5) * 0.09 * spl;
    pos.setXYZ(i, x * k + bend * t * t + jag, y, z * k + jag);
  }
  pos.needsUpdate = true;
  g.computeVertexNormals();
  paint(g, (x, y, z, out) => {
    const t = (y + len * 0.5) / len;
    mixHex('#6b4a28', '#8f6a3c', hash3i(Math.round(y * 40), 0, 0, 12) * 0.8, out);
    if (t > 0.88) mixHex('#8f6a3c', '#dcc493', (t - 0.88) / 0.12, out);   // pale exposed splinter
  });
  xform(g, 0, len * 0.5, 0);
  return g;
}

/** Small wood shard, used for the debris that bursts out of a broken crate. */
export function shardGeo() {
  const g = new THREE.BoxGeometry(0.14, 0.045, 0.05);
  paint(g, (x, y, z, out) => mixHex('#5a3a1e', '#a07444', hash3i(Math.round(x * 30), Math.round(y * 30), Math.round(z * 30), 19), out));
  return facet(g);
}

// ---------------------------------------------------------------------------
// Boundary
// ---------------------------------------------------------------------------

/**
 * A broken standing stone. Three variants keep the ring from reading as one
 * shape repeated; the crowns are chewed away by a per-angle wave so every
 * pillar ends in a different jagged profile against the sky.
 */
export function pillarGeo(rng, variant) {
  const h = [4.6, 3.4, 5.4][variant] * rng.range(0.94, 1.06);
  const rb = [0.46, 0.58, 0.4][variant];
  const rt = rb * [0.72, 0.55, 0.8][variant];
  const sides = [7, 6, 8][variant];
  const g = new THREE.CylinderGeometry(rt, rb, h, sides, 5, false);
  xform(g, 0, h * 0.5, 0);

  const p1 = rng.range(0, 6.28), p2 = rng.range(0, 6.28);
  const bite = [0.9, 0.55, 1.3][variant];
  const pos = g.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const r = Math.hypot(x, z);
    // The crown wave is a function of angle only, so the cap ring and the top
    // side ring — different vertices at the same place — break identically.
    const ang = r > 1e-4 ? Math.atan2(z, x) : 0;
    const crown = r > 1e-4
      ? 0.5 + 0.32 * Math.sin(ang * 2 + p1) + 0.18 * Math.sin(ang * 3 + p2)
      : 0.5;
    const top = smoothstep(h * 0.66, h, y);
    const ny = y - top * crown * bite;
    // lean the whole stone slightly and swell it near the base
    const swell = 1 + smoothstep(h * 0.4, 0, y) * 0.14;
    pos.setXYZ(i, x * swell, ny, z * swell);
  }
  pos.needsUpdate = true;
  roughen(g, 0.055, 1.6, variant * 17 + 3);

  const out = facet(g);
  paint(out, (x, y, z, col) => {
    const damp = smoothstep(1.3, 0.0, y);                  // dark, wet, mossy base
    const moss = clamp01(noise3(x * 1.4, y * 0.8, z * 1.4, 6) * 1.4 - 0.35) * damp;
    const wear = noise3(x * 2.2, y * 1.1, z * 2.2, 9);
    mixHex('#6f6a60', '#a9a396', wear, col);
    toward(col, '#4c5a30', moss * 0.75);
    col.multiplyScalar(lerp(0.7, 1.06, smoothstep(0.0, 2.2, y)));
    return col;
  });
  return out;
}

/** Sharpened palisade stake — the cheap fencing between the standing stones. */
export function stakeGeo(rng) {
  const h = rng.range(1.7, 2.5);
  const r = rng.range(0.075, 0.11);
  const g = new THREE.CylinderGeometry(r * 0.12, r, h, 6, 3);
  xform(g, 0, h * 0.5, 0);
  roughen(g, 0.02, 5, 44);
  const out = facet(g);
  paint(out, (x, y, z, col) => {
    mixHex('#4a3520', '#8a6338', noise3(x * 6, y * 1.5, z * 6, 15), col);
    col.multiplyScalar(lerp(0.66, 1.05, smoothstep(0, 1.0, y)));
  });
  return out;
}

/**
 * Rubble: a lumpy boulder, unit-sized so instances can scale it freely.
 *
 * `detail` is a real budget knob, not a nicety. At detail 1 this is 80
 * triangles, and the arena scatters ~400 of them — 32k triangles, most of it
 * spent on 5cm pebbles nobody will ever see the silhouette of. Boulders keep
 * the round profile; floor grit gets detail 0 and 20 triangles.
 */
export function rockGeo(seed, detail = 1) {
  const g = new THREE.IcosahedronGeometry(1, detail);
  const pos = g.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const d = 0.72 + noise3(x * 1.7 + seed, y * 1.7, z * 1.7, seed) * 0.5;
    pos.setXYZ(i, x * d, y * d * 0.78, z * d);
  }
  pos.needsUpdate = true;
  g.computeVertexNormals();
  paint(g, (x, y, z, col) => {
    mixHex('#63605a', '#a8a294', noise3(x * 2.4, y * 2.4, z * 2.4, 22), col);
    col.multiplyScalar(lerp(0.72, 1.0, smoothstep(-0.6, 0.7, y)));
  });
  return g;
}

/**
 * A ruined arch. Two of these frame the arena on opposite sides — they give the
 * skyline something to break, and they tell the camera where "front" is.
 */
export function archGeo(rng) {
  const span = 1.62;
  const parts = [];
  for (const sx of [-1, 1]) {
    const h = sx < 0 ? 3.5 : 3.2;
    const leg = new THREE.CylinderGeometry(0.34, 0.46, h, 7, 4);
    xform(leg, sx * span, h * 0.5, 0);
    parts.push(leg);
  }
  // Arc broken away on one side: sweeping only 0.68pi leaves a stub hanging.
  const arc = new THREE.TorusGeometry(span, 0.3, 6, 16, Math.PI * 0.68);
  xform(arc, 0, 3.2, 0, 0, 0, Math.PI * 0.06);
  parts.push(arc);

  const merged = mergeGeometries(parts, false);
  roughen(merged, 0.05, 1.5, 61);
  const out = facet(merged);
  paint(out, (x, y, z, col) => {
    const damp = smoothstep(1.2, 0.0, y);
    const moss = clamp01(noise3(x * 1.2, y * 0.7, z * 1.2, 6) * 1.3 - 0.3) * damp;
    mixHex('#6b665c', '#b0aa9c', noise3(x * 2, y, z * 2, 9), col);
    toward(col, '#4c5a30', moss * 0.7);
    col.multiplyScalar(lerp(0.72, 1.05, smoothstep(0, 2.5, y)));
  });
  return out;
}

/** Wall torch: post, iron collar, charred bowl. The flame is a separate quad. */
export function torchGeo(rng) {
  const h = rng.range(2.0, 2.3);
  const post = new THREE.CylinderGeometry(0.06, 0.085, h, 6, 2);
  xform(post, 0, h * 0.5, 0);
  paint(post, (x, y, z, col) => {
    mixHex('#3b2a18', '#6b4c2b', noise3(x * 8, y * 1.4, z * 8, 27), col);
    col.multiplyScalar(lerp(0.7, 1.0, smoothstep(0, 1.4, y)));
  });

  const collar = new THREE.TorusGeometry(0.085, 0.022, 4, 10);
  xform(collar, 0, h - 0.24, 0, Math.PI / 2, 0, 0);
  paint(collar, (x, y, z, col) => col.set('#3a3630'));

  const bowl = new THREE.CylinderGeometry(0.16, 0.085, 0.2, 8, 1, true);
  xform(bowl, 0, h - 0.08, 0);
  paint(bowl, (x, y, z, col) => mixHex('#241d18', '#5b4a3a', smoothstep(h - 0.2, h + 0.05, y), col));

  // Charred fuel poking out of the bowl — reads at the silhouette scale.
  const parts = [post, collar, bowl];
  for (let i = 0; i < 3; i++) {
    const log = new THREE.CylinderGeometry(0.022, 0.03, 0.3, 4, 1);
    xform(log, 0, h + 0.03, 0, rng.range(-0.4, 0.4), rng.range(0, 3.14), rng.range(-0.4, 0.4));
    paint(log, (x, y, z, col) => mixHex('#1a1512', '#4a3a2c', smoothstep(h, h + 0.2, y), col));
    parts.push(log);
  }
  const merged = mergeGeometries(parts, false);
  merged.userData.torchHeight = h;
  return merged;
}

/** Banner cloth: a plane subdivided enough that the wind shader can ripple it. */
export function bannerGeo(w = 1.15, h = 2.1) {
  const g = new THREE.PlaneGeometry(w, h, 6, 10);
  // Hang from y=0 downward so the wind shader's height term (which drives
  // motion by |y|) whips the free hem and leaves the fixed top edge alone.
  xform(g, 0, -h * 0.5, 0);
  paint(g, (x, y, z, col) => col.set('#ffffff'));
  return g;
}

// ---------------------------------------------------------------------------
// Foliage
// ---------------------------------------------------------------------------

/**
 * One grass tuft: three crossed blades, each a tapered 3-segment ribbon that
 * curves forward. Built by hand rather than from PlaneGeometry so the taper and
 * the curl are exact and there isn't a single wasted vertex.
 *
 * Vertex y is used directly by the wind shader as the bend weight, so blades
 * must be modelled standing up from y=0.
 */
export function grassTuftGeo(rng, blades = 7, maxHeight = 0.5) {
  const SEG = 3;
  const vertsPerBlade = (SEG + 1) * 2;
  const total = blades * vertsPerBlade;
  const position = new Float32Array(total * 3);
  const normal = new Float32Array(total * 3);
  const uv = new Float32Array(total * 2);
  const color = new Float32Array(total * 3);
  const index = [];

  // Authored for a warm key light. The root is a deep shadowed green rather
  // than a mid green: the darkness at the base of the blade is what makes a
  // field read as a *mass* of vegetation instead of a scatter of individual
  // spikes, and it is the single cheapest depth cue in the whole arena.
  const root = new THREE.Color('#1f2f10');
  const base = new THREE.Color('#3d5f18');
  const tip = new THREE.Color('#83a72e');
  const dry = new THREE.Color('#c39a3c');
  const col = new THREE.Color();

  for (let b = 0; b < blades; b++) {
    const yaw = (b / blades) * Math.PI * 2 + rng.range(-0.5, 0.5);
    const ca = Math.cos(yaw), sa = Math.sin(yaw);
    // Wide height spread inside a single tussock — a clump where every blade is
    // the same length reads as a paintbrush.
    const h = maxHeight * rng.range(0.38, 1.0);
    // Wide enough to hold a colour — hair-thin ribbons alias into flickering
    // pale lines and read as wire — but no wider. At 8cm a "blade" is a leaf of
    // maize, and the field turns into a crop.
    const w = rng.range(0.026, 0.042);
    const curl = rng.range(0.22, 0.52) * h;
    const dryness = rng.range(0, 1) * rng.range(0, 1);   // squared: mostly green, occasionally straw
    // Blades fan out from a common crown rather than sharing one point: a
    // tussock has a footprint, and the footprint is what reads as a plant.
    const spoke = rng.range(0.02, 0.105);
    const ox = ca * spoke + rng.range(-0.03, 0.03);
    const oz = sa * spoke + rng.range(-0.03, 0.03);

    for (let s = 0; s <= SEG; s++) {
      const t = s / SEG;
      const y = h * (t * 0.82 + t * t * 0.18);
      const fwd = curl * t * t;                     // parabolic droop reads as weight
      // Held wide for the first third, then tapering hard to a point: the shape
      // of an actual blade, not a triangle.
      const hw = w * (1 - smoothstep(0.25, 1.0, t) * 0.94) * 0.5;
      col.copy(base).lerp(tip, t * 0.9 + 0.1);
      col.lerp(root, smoothstep(0.42, 0.0, t) * 0.85);
      col.lerp(dry, dryness * (0.25 + t * 0.6));
      for (let k = 0; k < 2; k++) {
        const i = (b * vertsPerBlade + s * 2 + k);
        const side = k === 0 ? -hw : hw;
        const px = ox + ca * fwd - sa * side;
        const pz = oz + sa * fwd + ca * side;
        position[i * 3] = px;
        position[i * 3 + 1] = y;
        position[i * 3 + 2] = pz;
        // Normal tilted off vertical: flat-up normals make grass glow white
        // under a high key light, tilted ones keep the field readable.
        // Normal tilted well off vertical: flat-up normals make every blade in
        // the field catch the key identically and the grass flares to a white
        // sheet. Tilting per blade yaw means neighbouring tufts shade
        // differently, which is what gives a lawn its texture.
        normal[i * 3] = -sa * 0.62;
        normal[i * 3 + 1] = 0.78;
        normal[i * 3 + 2] = ca * 0.62;
        uv[i * 2] = k;
        uv[i * 2 + 1] = t;
        color[i * 3] = col.r;
        color[i * 3 + 1] = col.g;
        color[i * 3 + 2] = col.b;
      }
      if (s < SEG) {
        const a = b * vertsPerBlade + s * 2;
        index.push(a, a + 1, a + 3, a, a + 3, a + 2);
      }
    }
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(position, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setAttribute('color', new THREE.BufferAttribute(color, 3));
  g.setIndex(index);
  return g;
}

/**
 * Ground litter: a few flat straws and twigs lying in the dirt.
 *
 * This exists because the arena floor is 60% of every frame and, between the
 * texture (half-metre detail) and the wear field (ten-metre detail), it had
 * nothing at the 20-40cm scale — which is precisely the scale that tells the
 * eye it is looking at *ground* rather than at a brown surface. Grass can't
 * fill it: grass is masked off the trodden floor on purpose, and that is where
 * the emptiness is. Dead litter belongs exactly there.
 *
 * Six triangles per clump, and it shares the grass material, so 1800 of them
 * cost one draw call and no new shader.
 */
export function litterGeo(rng, pieces = 3) {
  const total = pieces * 4;
  const position = new Float32Array(total * 3);
  const normal = new Float32Array(total * 3);
  const uv = new Float32Array(total * 2);
  const color = new Float32Array(total * 3);
  const index = [];
  // Ground-value, not straw-value. The first pass authored these at the
  // brightness of fresh hay and the arena floor came out looking like a spilled
  // box of drinking straws — the loudest thing in the frame, which is the exact
  // opposite of the job. Litter must read as *texture on the dirt*: you should
  // notice the floor is no longer smooth without ever noticing why.
  const straw = new THREE.Color('#7d6a45');
  const dead = new THREE.Color('#584a38');
  const rust = new THREE.Color('#6b4529');
  const grey = new THREE.Color('#4b463c');
  const col = new THREE.Color();

  for (let p = 0; p < pieces; p++) {
    const yaw = rng.range(0, Math.PI * 2);
    const ca = Math.cos(yaw), sa = Math.sin(yaw);
    // Short and broad rather than long and thin: a long thin piece reads as a
    // stick, and a floor covered in sticks reads as scatter. Chaff, husk and
    // leaf-litter is what a trodden floor actually collects.
    const len = rng.range(0.09, 0.26);
    const wid = rng.range(0.018, 0.05);
    // Splayed around a common centre, so a clump reads as something that fell
    // there rather than as one lonely stick.
    const ox = rng.range(-0.09, 0.09), oz = rng.range(-0.09, 0.09);
    // Lying flat but not perfectly: one end lifts, which is what catches the
    // key light and stops the whole clump vanishing into the dirt it sits on.
    const lift = rng.range(0.0, 0.055);
    const tw = rng.range(-0.5, 0.5);              // roll about the long axis

    col.copy(rng.chance(0.3) ? straw : dead);
    if (rng.chance(0.3) ) col.lerp(rust, rng.range(0.3, 0.8));
    if (rng.chance(0.3) ) col.lerp(grey, rng.range(0.35, 0.85));
    col.multiplyScalar(rng.range(0.6, 1.0));

    for (let s = 0; s < 2; s++) {
      const t = s;                                 // 0 = butt, 1 = tip
      const cx = ox + ca * len * (t - 0.35);
      const cz = oz + sa * len * (t - 0.35);
      const y = 0.006 + lift * t * t;
      const hw = wid * (s === 0 ? 0.5 : 0.22);     // tapers to a point
      for (let k = 0; k < 2; k++) {
        const i = p * 4 + s * 2 + k;
        const side = k === 0 ? -hw : hw;
        position[i * 3] = cx - sa * side;
        position[i * 3 + 1] = y + side * tw;
        position[i * 3 + 2] = cz + ca * side;
        normal[i * 3] = -sa * 0.3 * tw;
        normal[i * 3 + 1] = 0.95;
        normal[i * 3 + 2] = ca * 0.3 * tw;
        uv[i * 2] = k;
        uv[i * 2 + 1] = t;
        // Darker at the buried end: the butt is damp, the tip is sun-bleached.
        const f = 0.6 + t * 0.34;
        color[i * 3] = col.r * f;
        color[i * 3 + 1] = col.g * f;
        color[i * 3 + 2] = col.b * f;
      }
    }
    const a = p * 4;
    index.push(a, a + 1, a + 3, a, a + 3, a + 2);
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(position, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setAttribute('color', new THREE.BufferAttribute(color, 3));
  g.setIndex(index);
  return g;
}

// ---------------------------------------------------------------------------
// The monument
// ---------------------------------------------------------------------------

/**
 * The Stick Saint: a colossal ruined effigy of a stick figure holding a stick
 * aloft, on a stepped plinth.
 *
 * The arena had no focal object inside it at all. Everything tall sat on the
 * wall line, which meant the middle distance — the band the camera spends the
 * entire game looking through — was barrels. A fighting pit needs one thing
 * worth standing in front of, and the joke the banners already tell (a crowd
 * that considers a stick divine) had nowhere to land in three dimensions.
 *
 * Ruined on purpose, and asymmetrically: the left arm is gone at the shoulder
 * and lies in the dirt at its feet, the torso is cracked through and offset,
 * and the crown is chewed. A pristine statue reads as an asset drop; a broken
 * one reads as history.
 *
 * ~430 triangles, one draw call. `userData.height` is the tip of the stick.
 */
export function monumentGeo(rng) {
  const parts = [];
  const push = (g) => parts.push(g);

  // --- plinth: two stepped blocks, the upper one settled off-square ---------
  const step0 = new THREE.BoxGeometry(3.05, 0.52, 3.05);
  xform(step0, 0, 0.26, 0, 0, rng.range(-0.05, 0.05), 0);
  push(step0);
  const step1 = new THREE.BoxGeometry(2.32, 0.44, 2.32);
  xform(step1, rng.range(-0.06, 0.06), 0.73, rng.range(-0.06, 0.06), 0.02, rng.range(-0.2, 0.2), -0.015);
  push(step1);

  const FOOT = 0.95;                       // top of the plinth

  // --- legs -----------------------------------------------------------------
  for (const sx of [-1, 1]) {
    const h = 1.95 * rng.range(0.97, 1.03);
    const leg = new THREE.CylinderGeometry(0.3, 0.42, h, 6, 2);
    xform(leg, sx * 0.44, FOOT + h * 0.5, 0, 0, rng.range(0, 1), sx * -0.03);
    push(leg);
  }

  // --- torso, cracked through and offset ------------------------------------
  const lower = new THREE.CylinderGeometry(0.56, 0.66, 1.05, 8, 1);
  xform(lower, 0, FOOT + 1.95 + 0.52, 0, 0, 0.3, 0.02);
  push(lower);
  // The upper half has slipped 9cm on the fracture and rotated with it. That
  // one offset does more for "ruin" than any amount of surface noise.
  const upper = new THREE.CylinderGeometry(0.46, 0.56, 1.0, 8, 1);
  xform(upper, 0.09, FOOT + 3.0 + 0.5, -0.03, 0.015, 0.9, 0.055);
  push(upper);

  const SH = FOOT + 4.02;                  // shoulder line
  const shoulders = new THREE.BoxGeometry(1.44, 0.34, 0.56);
  xform(shoulders, 0.1, SH, -0.03, 0.02, 0.06, 0.05);
  push(shoulders);

  // --- head: squat, faceted, brow heavy ------------------------------------
  // A neck, so the head is a head rather than a lump sitting on the shoulders.
  const neck = new THREE.CylinderGeometry(0.2, 0.26, 0.3, 6, 1);
  xform(neck, 0.12, SH + 0.2, -0.02);
  push(neck);
  const head = new THREE.IcosahedronGeometry(0.55, 0);
  xform(head, 0.13, SH + 0.78, -0.02, rng.range(0, 1), rng.range(0, 6.28), 0.06, 1, 1.18, 0.88);
  push(head);
  const brow = new THREE.BoxGeometry(0.9, 0.17, 0.54);
  xform(brow, 0.13, SH + 0.9, -0.07, 0.13, 0.05, 0.04);
  push(brow);

  // --- right arm, raised, gripping the stick --------------------------------
  const upperArm = new THREE.CylinderGeometry(0.19, 0.24, 1.12, 5, 1);
  xform(upperArm, 0.78, SH + 0.5, -0.02, 0, 0, -0.46);
  push(upperArm);
  const foreArm = new THREE.CylinderGeometry(0.15, 0.19, 1.0, 5, 1);
  xform(foreArm, 1.26, SH + 1.42, 0.02, 0, 0, -0.2);
  push(foreArm);
  const fist = new THREE.IcosahedronGeometry(0.24, 0);
  xform(fist, 1.42, SH + 1.9, 0.02);
  push(fist);

  // The relic itself: a stone stick, held high, snapped at the far end because
  // of course it is. Kept close to vertical on purpose — the silhouette has to
  // say "holding something up", and a stick at forty-five degrees reads as a
  // crossbar and turns the whole monument into a scarecrow.
  const relic = new THREE.CylinderGeometry(0.09, 0.15, 2.75, 5, 1);
  xform(relic, 1.58, SH + 2.9, 0.04, 0.05, 0, -0.16);
  push(relic);

  // --- left arm: gone. A stump, and the limb itself in the dirt ------------
  const stump = new THREE.CylinderGeometry(0.21, 0.25, 0.42, 5, 1);
  xform(stump, -0.6, SH + 0.02, -0.03, 0, 0, 0.62);
  push(stump);

  const fallen = new THREE.CylinderGeometry(0.17, 0.23, 1.55, 5, 1);
  xform(fallen, -1.85, 0.22, 0.72, Math.PI * 0.5, rng.range(0, 3), 0.32);
  push(fallen);

  // Chunks shed off the ruin, piled where they would have landed.
  for (let i = 0; i < 5; i++) {
    const a = rng.range(0, Math.PI * 2);
    const r = rng.range(1.5, 2.5);
    const s = rng.range(0.16, 0.4);
    const chunk = new THREE.IcosahedronGeometry(s, 0);
    xform(chunk, Math.cos(a) * r, s * 0.6, Math.sin(a) * r,
      rng.range(0, 3), rng.range(0, 6.28), rng.range(0, 3), 1, rng.range(0.6, 0.9), 1);
    push(chunk);
  }

  const flat = parts.map((g) => {
    if (!g.index) return g;
    const n = g.toNonIndexed();
    g.dispose();
    return n;
  });
  const merged = mergeGeometries(flat, false);
  roughen(merged, 0.045, 1.1, 907);
  const out = facet(merged);

  // Warm eroded sandstone, deliberately a different stone from the cold granite
  // of the wall: the monument has to read as a made thing among found ones.
  paint(out, (x, y, z, col) => {
    const grain = noise3(x * 1.7, y * 0.9, z * 1.7, 71);
    // Pitched bright and warm. It is multiplied by the wall's grey granite map,
    // which pulls a full magnitude of warmth back out of it — authored at the
    // value it should end up at, the monument comes out the same cold slate as
    // the ring it is supposed to stand clear of.
    mixHex('#b39a72', '#f0dcb4', grain, col);
    // Sun bleach up top, damp and dark at the foot.
    col.multiplyScalar(lerp(0.7, 1.18, smoothstep(0.0, 4.6, y)));
    // Lichen: cool green-grey, pooling in the lower half and on the north face.
    const lich = clamp01(noise3(x * 2.1, y * 1.3, z * 2.1, 18) * 1.5 - 0.5)
      * smoothstep(4.4, 0.6, y);
    toward(col, '#6b7a4e', lich * 0.7);
    // Soot streaks running down from the crown, where six torches have smoked
    // at it for a very long time.
    const streak = clamp01(noise3(x * 3.4, y * 0.22, z * 3.4, 55) * 1.7 - 0.72)
      * smoothstep(1.0, 4.2, y);
    toward(col, '#4a4038', streak * 0.55);
  });
  out.userData.height = SH + 3.8;
  out.userData.footprint = 1.5;
  return out;
}

// ---------------------------------------------------------------------------
// Backdrop
// ---------------------------------------------------------------------------

/**
 * The sun, as the backdrop understands it. Kept in sync by eye with
 * `render/LightRig` — the backdrop is unlit, so this vector is the only thing
 * telling two hundred distant trees which side of them the light is on. It does
 * not have to be exact; it has to be *consistent* with the lit geometry in the
 * foreground, or the eye reads the horizon as a different time of day.
 */
const SUN = new THREE.Vector3(0.52, 0.55, 0.65).normalize();

/**
 * Distant conifer.
 *
 * Drawn unlit (one instanced draw for the whole treeline, no shadow, no fog) but
 * *shaded*: a Lambert term against the sun is baked into the vertex colours, so
 * each skirt has a gold-green lit face and a cool shadow face. That single term
 * is the difference between a forest and a row of flat triangles.
 *
 * The silhouette is deliberately ragged — every skirt is offset, rotated, and
 * has its hem chewed by a per-angle wave — because a stack of clean isoceles
 * cones reads as clip-art no matter how well it is shaded.
 */
export function coniferGeo(rng, slim = false) {
  const h = rng.range(6.0, 10.5);
  const r = h * (slim ? rng.range(0.15, 0.2) : rng.range(0.21, 0.29));
  const parts = [];

  const trunk = new THREE.CylinderGeometry(0.1, 0.26, h * 0.42, 5, 1);
  xform(trunk, 0, h * 0.21, 0);
  parts.push(trunk);

  const skirts = slim ? 5 : 4;
  for (let i = 0; i < skirts; i++) {
    const t = i / skirts;
    // Skirts shrink and shorten toward the crown, and the topmost one is a
    // long spire — real conifers taper to a point, they don't stop flat.
    const top = i === skirts - 1;
    const rr = r * (1 - t * 0.62) * (top ? 0.62 : 1);
    const hh = h * (top ? 0.34 : 0.4 - t * 0.06);
    const cone = new THREE.ConeGeometry(rr, hh, 7, 1);
    // Chew the hem: per-angle wave, applied only to the skirt ring so the
    // apex stays welded and the cone can't tear.
    const p1 = rng.range(0, 6.28), p2 = rng.range(0, 6.28);
    const pos = cone.attributes.position;
    for (let k = 0; k < pos.count; k++) {
      const x = pos.getX(k), y = pos.getY(k), z = pos.getZ(k);
      const rad = Math.hypot(x, z);
      if (rad < 1e-4) continue;
      const ang = Math.atan2(z, x);
      const wave = 1 + 0.19 * Math.sin(ang * 3 + p1) + 0.12 * Math.sin(ang * 5 + p2);
      const droop = (wave - 1) * hh * 0.5;
      pos.setXYZ(k, x * wave, y - Math.abs(droop) * 0.7, z * wave);
    }
    pos.needsUpdate = true;
    cone.computeVertexNormals();
    xform(cone, rng.range(-0.06, 0.06) * r, h * (0.3 + t * 0.5 * (skirts / 4)), rng.range(-0.06, 0.06) * r,
      0, rng.range(0, 6.28), 0);
    parts.push(cone);
  }

  const merged = mergeGeometries(parts, false);
  paintN(merged, (x, y, z, nx, ny, nz, col) => {
    // Half-Lambert: a hard N.L on a silhouette layer crushes the shadow side to
    // black and the tree reads as a hole. Wrapping it keeps form in the dark.
    const nl = clamp01((nx * SUN.x + ny * SUN.y + nz * SUN.z) * 0.5 + 0.5);
    // Values kept low and the chroma kept off the green. This layer bypasses
    // tone mapping, so anything authored at the brightness the foreground ends
    // up at will out-punch the foreground — a mint-green treeline floating over
    // the wall is the fastest way to lose the horizon.
    mixHex('#15202a', '#4c6626', Math.pow(nl, 1.35), col);
    // Warm kiss on the summits, cool haze pooling in the understorey.
    toward(col, '#b09a55', clamp01(nl - 0.68) * 1.9 * smoothstep(h * 0.35, h * 0.95, y));
    toward(col, '#63798c', smoothstep(h * 0.55, 0, y) * 0.5);
  });
  return merged;
}

/**
 * Distant broadleaf: a clump of overlapping lumps rather than a cone. Mixed into
 * the treeline at about one in four, because a horizon made of a single tree
 * species is the other way a forest reads as wallpaper.
 */
export function broadleafGeo(rng) {
  const h = rng.range(4.5, 7.5);
  const parts = [];
  const trunk = new THREE.CylinderGeometry(0.11, 0.24, h * 0.55, 5, 1);
  xform(trunk, 0, h * 0.275, 0);
  parts.push(trunk);

  const lumps = 4;
  const spread = h * rng.range(0.2, 0.28);
  for (let i = 0; i < lumps; i++) {
    const a = (i / lumps) * Math.PI * 2 + rng.range(-0.4, 0.4);
    const rad = i === 0 ? 0 : spread * rng.range(0.5, 1.0);
    const s = h * rng.range(0.17, 0.26) * (i === 0 ? 1.25 : 1);
    const blob = new THREE.IcosahedronGeometry(s, 0);
    xform(blob, Math.cos(a) * rad, h * (0.62 + rng.range(-0.06, 0.14)), Math.sin(a) * rad,
      rng.range(0, 3), rng.range(0, 6.28), rng.range(0, 3), 1, rng.range(0.72, 0.95), 1);
    parts.push(blob);
  }
  // IcosahedronGeometry is non-indexed and CylinderGeometry is not; merging
  // mixed indexing silently returns null. Flatten everything first.
  const flat = parts.map((g) => {
    if (!g.index) return g;
    const n = g.toNonIndexed();
    g.dispose();
    return n;
  });
  const merged = facet(mergeGeometries(flat, false));
  paintN(merged, (x, y, z, nx, ny, nz, col) => {
    const nl = clamp01((nx * SUN.x + ny * SUN.y + nz * SUN.z) * 0.5 + 0.5);
    mixHex('#192319', '#5b682a', Math.pow(nl, 1.5), col);
    toward(col, '#bda85e', clamp01(nl - 0.72) * 2.2);
    toward(col, '#63798c', smoothstep(h * 0.6, 0, y) * 0.45);
  });
  return merged;
}

/** Bare dead tree for the outer bank — pure silhouette value. */
export function deadTreeGeo(rng) {
  const h = rng.range(3.4, 5.2);
  const parts = [];
  const trunk = new THREE.CylinderGeometry(0.09, 0.24, h, 6, 3);
  xform(trunk, 0, h * 0.5, 0);
  const pos = trunk.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const t = y / h;
    pos.setXYZ(i, x + Math.sin(t * 2.3) * 0.35 * t, y, z + Math.cos(t * 1.7) * 0.28 * t);
  }
  pos.needsUpdate = true;
  parts.push(trunk);

  // A dead tree with four twigs on it is a telegraph pole. What reads at
  // silhouette distance is a *branching* structure, so every primary branch
  // forks once — twelve to twenty limbs for the price of a nested loop, and the
  // outline finally looks like something that grew.
  const branches = 5 + Math.floor(rng.next() * 3);
  for (let i = 0; i < branches; i++) {
    const t = rng.range(0.4, 0.96);
    const len = h * rng.range(0.26, 0.5) * (1 - t * 0.35);
    const bx = Math.sin(t * 2.3) * 0.35 * t;
    const bz = Math.cos(t * 1.7) * 0.28 * t;
    const pitch = rng.range(0.45, 1.05);
    const yaw = rng.range(0, 6.28);
    const br = new THREE.CylinderGeometry(0.035, 0.1, len, 4, 1);
    xform(br, 0, len * 0.5, 0);
    xform(br, bx, h * t, bz, pitch, yaw, 0);
    parts.push(br);

    // Where the limb ends, in world terms — the fork hangs off that point.
    const ex = bx + Math.sin(yaw) * Math.sin(pitch) * len;
    const ez = bz + Math.cos(yaw) * Math.sin(pitch) * len;
    const ey = h * t + Math.cos(pitch) * len;
    const forks = rng.int(1, 2);
    for (let k = 0; k < forks; k++) {
      const flen = len * rng.range(0.4, 0.72);
      const tw = new THREE.CylinderGeometry(0.015, 0.04, flen, 3, 1);
      xform(tw, 0, flen * 0.5, 0);
      xform(tw, ex, ey, ez, pitch + rng.range(-0.55, 0.4), yaw + rng.range(-1.1, 1.1), 0);
      parts.push(tw);
    }
  }
  const merged = mergeGeometries(parts, false);
  const out = facet(merged);
  paint(out, (x, y, z, col) => {
    mixHex('#3a2c20', '#6a5340', noise3(x * 4, y * 1.2, z * 4, 31), col);
    col.multiplyScalar(lerp(0.72, 1.0, smoothstep(0, 3, y)));
  });
  return out;
}
