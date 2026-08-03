import * as THREE from 'three';
import { grassTuftGeo, litterGeo } from './geometry.js';
import { addWindAttributes, applyWind } from './wind.js';
import { jitteredScatter } from './scatter.js';
import { fbm2, clamp01, smoothstep, lerp } from './noise.js';

const _m4 = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _scl = new THREE.Vector3();
const _eul = new THREE.Euler();
const _col = new THREE.Color();
// Warm, saturated, and authored for a bright key. The old pair sat at low
// chroma, which under a cool ambient turned the whole field the colour of
// dishwater — the review called it "pale blue-white spikes" and it was right.
const _dry = new THREE.Color('#c39441');
const _lush = new THREE.Color('#66922a');
const _rust = new THREE.Color('#a8622c');

const TUFT_HEIGHT = 0.5;

/**
 * Every blade of grass in the arena: one InstancedMesh, one draw call, ~3000
 * tufts of 3 blades each.
 *
 * Density is masked by the terrain's wear field, so grass genuinely refuses to
 * grow on the trodden paths and in the churned middle. That single rule does
 * more for believability than any amount of blade detail — the shape of the
 * fighting ground gets told twice, once in the dirt colour and once in what
 * survives on it.
 */
export class Foliage {
  constructor({ terrain, rng, radius, budget = 6000, litter = 0 }) {
    this.terrain = terrain;
    this.rng = rng;
    this.radius = radius;
    // Tuft budget. 6 blades x 3 segments = 36 triangles per tussock, so this is
    // the single biggest triangle knob in the arena — it is the first thing the
    // quality tier should turn down.
    this.budget = budget;
    this.litterBudget = litter;
    this.mesh = null;
  }

  build(makeMat, windUniforms, blocked) {
    const rng = this.rng;
    const R = this.radius;
    const pad = this.terrain.medallionRadius ?? 2.75;

    const density = (x, z) => {
      const r = Math.hypot(x, z);
      const wear = this.terrain.wearAt(x, z);

      // Clumping is everything. Spreading a fixed budget thinly across the
      // whole floor produces one lonely tuft every couple of metres, and a
      // single tuft standing by itself in bare dirt does not read as grass — it
      // reads as a plant. Grass has to arrive as a *sward*. So the noise mask is
      // contrasty and it multiplies rather than merely modulates: where grass
      // grows it grows thick, and elsewhere there is honestly none.
      const clump = smoothstep(0.4, 0.63, fbm2(x * 0.15, z * 0.15, 771, 3));
      const fine = smoothstep(0.35, 0.7, fbm2(x * 0.55, z * 0.55, 913, 2));

      // Bare where it's walked, thickening toward the untouched edges.
      let d = smoothstep(0.5, 0.12, wear) * (0.12 + 0.88 * clump);
      // A handful of survivors in the churned middle, but only inside a clump —
      // stragglers scattered evenly across bare dirt look like a sampling bug.
      d = Math.max(d, 0.5 * clump * fine * (1 - wear));
      // A dense fringe piles up against the wall where nothing tramples it.
      d = Math.max(d, smoothstep(R - 9.0, R - 0.3, r) * (0.72 + 0.28 * clump));
      // Weeds keep going up the outer bank, so the arena doesn't end at a line —
      // and they carry on well past the crest, which is what stops the top of
      // the bank presenting a bare lit slope to the camera.
      if (r > R) d = 0.95 * smoothstep(R + 15, R, r) * (0.5 + 0.5 * clump);
      // Nothing on the flagstones, and a fringe of survivors creeping back in
      // around their edge so the inlay isn't ringed by a clean stencil. Driven
      // off the pad's own radius so the two can never drift apart.
      d *= smoothstep(pad * 0.86, pad * 1.55, r);
      if (blocked && blocked(x, z)) d = 0;
      return clamp01(d);
    };

    // A finer grid than the tuft budget can fill, on purpose: the budget thins
    // afterwards, uniformly, so the clumps stay dense relative to each other
    // instead of the grid capping how tight a thicket can get.
    this.density = density;
    const raw = jitteredScatter(rng, {
      rMin: pad * 0.8,
      rMax: R + 15,
      cell: 0.3,
      accept: density,
    });

    // Thin to the triangle budget probabilistically rather than by truncating
    // the list: the scatter walks the grid in raster order, so cutting it short
    // would shave the far side of the arena bald instead of thinning evenly.
    const budget = Math.round(this.budget);
    const pts = [];
    const keep = Math.min(1, budget / Math.max(1, raw.length / 2));
    for (let i = 0; i < raw.length; i += 2) {
      if (keep >= 1 || rng.next() < keep) pts.push(raw[i], raw[i + 1]);
    }

    const count = pts.length / 2;
    // Six blades, not seven. Blade count is a straight multiplier on the arena's
    // largest triangle line item, and the sixth-to-seventh blade is the least
    // visible thing in the frame — spending it on 40% more tussocks instead is
    // the trade that actually shows up on screen.
    const geo = addWindAttributes(grassTuftGeo(rng, 6, TUFT_HEIGHT), count, rng, [0.55, 1.5]);

    // The rim term is the reason grass read as blue wire: the shared default is
    // a strong ice-blue Fresnel, and on a double-sided ribbon a millimetre wide
    // the Fresnel is at full strength over the entire blade from every angle.
    // So: a fraction of the strength, and warm — sun coming *through* a leaf is
    // gold, never cyan, and a low sun behind the field is the whole reason to
    // have a rim on grass at all.
    const mat = makeMat({
      color: '#ffffff', roughness: 0.9, metalness: 0.0,
      rim: 0.3, rimColor: '#ffc978', rimPower: 2.2, band: 0.26,
    });
    mat.vertexColors = true;
    mat.side = THREE.DoubleSide;
    applyWind(mat, windUniforms, { height: TUFT_HEIGHT, amp: 0.15, speed: 2.15, key: 'grass' });

    const mesh = new THREE.InstancedMesh(geo, mat, count);
    mesh.name = 'arenaGrass';
    // Grass takes shadow but never casts: the depth pass doesn't run the wind
    // displacement, so cast shadows would swim independently of the blades.
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    mesh.frustumCulled = false;   // one object spanning the whole arena

    for (let i = 0; i < count; i++) {
      const x = pts[i * 2], z = pts[i * 2 + 1];
      const y = this.terrain.heightAt(x, z);
      const r = Math.hypot(x, z);
      const wear = this.terrain.wearAt(x, z);

      // Most tufts are ordinary grass; a tenth shoot up as rangy weeds, which
      // is what gives the field a silhouette instead of a flat carpet. Capped
      // much lower than before — at 2.3x a "weed" was a 1.4m colourless spike
      // standing alone in the dirt, and a dozen of those across the arena is
      // what the eye latched onto instead of the grass.
      const weed = rng.chance(0.13);
      const s = weed ? rng.range(1.25, 1.62) : rng.range(0.68, 1.3);
      _pos.set(x, y - 0.02, z);
      _eul.set(rng.range(-0.09, 0.09), rng.range(0, Math.PI * 2), rng.range(-0.09, 0.09));
      _quat.setFromEuler(_eul);
      _scl.set(s * rng.range(0.85, 1.15), s, s * rng.range(0.85, 1.15));
      _m4.compose(_pos, _quat, _scl);
      mesh.setMatrixAt(i, _m4);

      // Colour: parched next to the paths, lush in the untouched fringe, with
      // enough per-tuft variance that no two neighbours match.
      const dryness = clamp01(wear * 1.3 + smoothstep(R - 3, R - 12, r) * 0.25 + rng.range(-0.18, 0.18));
      _col.copy(_lush).lerp(_dry, dryness * 0.9);
      const shade = lerp(0.72, 1.14, fbm2(x * 0.25, z * 0.25, 313, 2));
      // Weeds are straw, not grass: pushing them dry and dark gives the field a
      // second colour without a second draw call.
      if (weed) _col.lerp(_dry, 0.4).multiplyScalar(shade * 0.84);
      else _col.multiplyScalar(shade);
      // A few clumps have gone over entirely — rust-brown dead grass. Two or
      // three of these in a field is the difference between a colour and a
      // palette, and it costs nothing: it is the same instanced draw.
      if (rng.chance(0.06)) _col.lerp(_rust, rng.range(0.35, 0.7));
      mesh.setColorAt(i, _col);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.computeBoundingSphere();

    this.mesh = mesh;
    this.material = mat;
    this.count = count;
    return mesh;
  }

  /**
   * Dead ground litter: straw, twigs and shed leaves lying flat in the dirt.
   *
   * The complaint this answers is "large open stretches read as one plain warm
   * brown", and the reason grass could never answer it is that grass is
   * deliberately banned from exactly those stretches — they are bare *because*
   * they are the trodden fighting floor. Litter belongs there. It is what a
   * floor covered in broken sticks and knocked-over hay bales would actually
   * accumulate, it needs no wind and no shadow, and at six triangles a clump
   * two thousand of them cost less than fifty tussocks.
   *
   * Shares the grass material outright, so this is one extra draw call and no
   * extra shader program.
   */
  buildLitter(blocked) {
    const rng = this.rng;
    const R = this.radius;
    const pad = this.terrain.medallionRadius ?? 2.75;
    if (!this.litterBudget || !this.material) return null;

    // Roughly the inverse of the grass mask: densest where the ground is worn
    // bare and where the fighting concentrates, thinning out into the sward.
    const density = (x, z) => {
      const r = Math.hypot(x, z);
      const wear = this.terrain.wearAt(x, z);
      const grass = this.density ? this.density(x, z) : 0;
      // Drifts, not a carpet. Litter blows into hollows and piles against
      // things; an even sprinkle across the whole floor is the exact "uniform
      // scatter" tell this arena spends its whole build avoiding.
      const drift = smoothstep(0.3, 0.66, fbm2(x * 0.21, z * 0.21, 617, 3));
      let d = (0.28 + 0.72 * drift) * (0.35 + 0.65 * wear);
      d *= clamp01(1 - grass * 1.25);
      d *= smoothstep(R + 2, R - 4, r);           // stops before the bank
      d *= smoothstep(pad * 0.92, pad * 1.4, r);  // never on the flagstones
      if (blocked && blocked(x, z)) d = 0;
      return clamp01(d);
    };

    const raw = jitteredScatter(rng, { rMin: pad * 0.9, rMax: R - 0.6, cell: 0.34, accept: density });
    const budget = Math.round(this.litterBudget);
    const pts = [];
    const keep = Math.min(1, budget / Math.max(1, raw.length / 2));
    for (let i = 0; i < raw.length; i += 2) {
      if (keep >= 1 || rng.next() < keep) pts.push(raw[i], raw[i + 1]);
    }

    const total = pts.length / 2;
    if (!total) return null;

    // Two variants, split down the middle. One instanced clump repeated two
    // thousand times reads as a stamp however hard the per-instance yaw and
    // scale work, and at ankle height the player's eye is close enough to that
    // stamp to notice it. A second geometry is one draw call and no extra
    // triangles, and it is the difference between litter and a texture.
    const group = new THREE.Group();
    group.name = 'groundLitter';
    const half = Math.floor(total / 2);
    const spans = [[0, half], [half, total]];
    this.litterMeshes = [];

    for (let v = 0; v < spans.length; v++) {
      const [from, to] = spans[v];
      const count = to - from;
      if (count <= 0) continue;
      // The wind shader the grass material carries reads aPhase/aStiff off the
      // geometry; sharing the material means sharing that contract. Litter lies
      // at ankle height so the height-normalised bend term is ~1% — it shares
      // the program without visibly moving, right for a dead twig.
      const geo = addWindAttributes(litterGeo(rng, v === 0 ? 3 : 4), count, rng, [0.15, 0.4]);
      const mesh = new THREE.InstancedMesh(geo, this.material, count);
      mesh.name = `groundLitter${v}`;
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
      mesh.frustumCulled = false;
      this.#placeLitter(mesh, pts, from, count);
      group.add(mesh);
      this.litterMeshes.push(mesh);
    }

    this.litterCount = total;
    return group;
  }

  #placeLitter(mesh, pts, from, count) {
    const rng = this.rng;
    for (let i = 0; i < count; i++) {
      const x = pts[(from + i) * 2], z = pts[(from + i) * 2 + 1];
      const y = this.terrain.heightAt(x, z);
      const s = rng.range(0.55, 1.15);
      _pos.set(x, y + 0.004, z);
      _eul.set(rng.range(-0.05, 0.05), rng.range(0, Math.PI * 2), rng.range(-0.05, 0.05));
      _quat.setFromEuler(_eul);
      _scl.set(s * rng.range(0.8, 1.25), s * rng.range(0.6, 1.0), s * rng.range(0.8, 1.25));
      _m4.compose(_pos, _quat, _scl);
      mesh.setMatrixAt(i, _m4);

      // Value spread per clump, and all of it *below* one. Litter that can
      // brighten past the dirt it lies on stops being litter and becomes
      // confetti; the whole layer has to sit under the ground's own value or it
      // reads as a scatter bug rather than as debris.
      _col.setScalar(lerp(0.4, 0.86, fbm2(x * 0.9, z * 0.9, 823, 2)) * rng.range(0.75, 1.05));
      mesh.setColorAt(i, _col);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.computeBoundingSphere();
  }

  dispose() {
    this.mesh?.geometry.dispose();
    for (const m of this.litterMeshes ?? []) {
      m.geometry.dispose();
      m.dispose();
    }
    this.material?.dispose();
  }
}
