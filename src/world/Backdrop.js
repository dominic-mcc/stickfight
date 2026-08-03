import * as THREE from 'three';
import { coniferGeo, broadleafGeo, deadTreeGeo } from './geometry.js';
import { ridge2, fbm2, smoothstep, lerp, clamp01 } from './noise.js';

const _m4 = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _scl = new THREE.Vector3();
const _eul = new THREE.Euler();
const _col = new THREE.Color();
const _c2 = new THREE.Color();
const _c3 = new THREE.Color();
const HORIZON_HAZE = new THREE.Color('#e8cf9e');
// Sun azimuth in the xz plane, matching render/LightRig's sun vector. Used to
// warm the ridges and the treeline on the side the light comes from — without
// it the horizon is one even blue band and the frame has no warm/cool axis.
const SUN_AZ = Math.atan2(0.65, 0.52);

/**
 * Everything past the wall.
 *
 * The arena is 21m across, which is small — without depth layering the camera
 * spends the whole game looking at a fence. So the backdrop is built in four
 * distinct planes: the bank immediately outside the wall (owned by the
 * terrain), dead trees on it at ~30m, a conifer treeline at 60-105m, two
 * mountain curtains at 136m and 205m, and the sky behind all of it.
 *
 * All of it is unlit and fog-exempt with the aerial perspective baked into
 * vertex colours: it costs four draw calls and never needs a shadow.
 */
export class Backdrop {
  constructor({ terrain, rng, radius }) {
    this.terrain = terrain;
    this.rng = rng;
    this.radius = radius;
    this.group = new THREE.Group();
    this.group.name = 'arenaBackdrop';
    this.disposables = [];
  }

  build({ makeMat, skyTex, scene, quality = 1 }) {
    // Only claim the sky if the renderer hasn't already dressed one. Two
    // competing skies is a worse failure than none.
    if (skyTex && !scene.background && !scene.environment?.isTexture) {
      const geo = new THREE.SphereGeometry(240, 32, 20);
      const mat = new THREE.MeshBasicMaterial({
        map: skyTex,
        side: THREE.BackSide,
        depthWrite: false,
        fog: false,
        // Painted as final colour — running it through ACES would grey out the
        // horizon the whole arena is silhouetted against.
        toneMapped: false,
      });
      const dome = new THREE.Mesh(geo, mat);
      dome.name = 'skyDome';
      dome.renderOrder = -1000;
      dome.frustumCulled = false;
      dome.matrixAutoUpdate = false;
      this.group.add(dome);
      this.disposables.push(geo, mat);
    }

    this.#buildRidges();
    this.#buildForest(quality);
    this.#buildDeadTrees(makeMat);
    return this.group;
  }

  /**
   * Mountain curtains: a jagged strip of geometry facing inward. A silhouette
   * band is all a horizon ever is from inside a pit, and two of them at
   * different radii and values give real parallax as the camera orbits.
   */
  #buildRidges() {
    // Two curtains, each one flat value against the sky. That is the correct
    // graphic language for a horizon seen from inside a pit — the mistake would
    // be trying to model them. What they need instead is a warm/cool axis: the
    // flank facing the sun goes rose-gold, the flank away from it goes violet,
    // and the second curtain is lighter and cooler than the first so the two
    // read as distance rather than as a pattern.
    const layers = [
      { r: 136, base: -30, amp: 34, min: 15, near: '#2f3450', far: '#5c6480', sun: '#a86a52', seed: 5, segs: 150 },
      { r: 205, base: -40, amp: 46, min: 16, near: '#6d759a', far: '#9aa4c0', sun: '#c9967a', seed: 91, segs: 120 },
    ];
    for (const L of layers) {
      const cols = L.segs;
      const position = new Float32Array((cols + 1) * 2 * 3);
      const color = new Float32Array((cols + 1) * 2 * 3);
      const normal = new Float32Array((cols + 1) * 2 * 3);
      const uv = new Float32Array((cols + 1) * 2 * 2);
      const index = [];
      for (let i = 0; i <= cols; i++) {
        const a = (i / cols) * Math.PI * 2;
        const cx = Math.cos(a), cz = Math.sin(a);
        // Sampled on the unit circle so the ridge line is seamless where it
        // wraps — a visible join in a horizon is unforgivable.
        const rr = ridge2(cx * 3.1 + 20, cz * 3.1 + 20, L.seed, 4);
        const detail = fbm2(cx * 9 + 5, cz * 9 + 5, L.seed + 7, 3);
        const peak = L.min + rr * L.amp + (detail - 0.5) * L.amp * 0.22;
        const x = cx * L.r, z = cz * L.r;
        const i2 = i * 2;
        position[i2 * 3] = x; position[i2 * 3 + 1] = L.base; position[i2 * 3 + 2] = z;
        position[(i2 + 1) * 3] = x; position[(i2 + 1) * 3 + 1] = peak; position[(i2 + 1) * 3 + 2] = z;

        // Haze pools at the base and the summits catch the low sun.
        _col.set(L.far);
        _c2.set(L.near);
        const topT = clamp01((peak - L.min) / L.amp);
        _col.lerp(_c2, 0.25 + topT * 0.6);
        // Broad warm wash centred on the sun's azimuth, strongest on the peaks.
        let da = a - SUN_AZ;
        while (da > Math.PI) da -= Math.PI * 2;
        while (da < -Math.PI) da += Math.PI * 2;
        const sunFacing = Math.pow(clamp01(Math.cos(da) * 0.5 + 0.5), 2.6);
        _col.lerp(_c3.set(L.sun), sunFacing * (0.3 + topT * 0.45));
        const baseCol = _c3.set(L.far).lerp(HORIZON_HAZE, 0.3 + sunFacing * 0.3);
        for (let k = 0; k < 2; k++) {
          const c = k === 0 ? baseCol : _col;
          const j = i2 + k;
          color[j * 3] = c.r; color[j * 3 + 1] = c.g; color[j * 3 + 2] = c.b;
          normal[j * 3] = -cx; normal[j * 3 + 1] = 0; normal[j * 3 + 2] = -cz;
          uv[j * 2] = i / cols; uv[j * 2 + 1] = k;
        }
        if (i < cols) {
          const a0 = i2;
          index.push(a0, a0 + 1, a0 + 2, a0 + 1, a0 + 3, a0 + 2);
        }
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(position, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      geo.setAttribute('color', new THREE.BufferAttribute(color, 3));
      geo.setIndex(index);
      const mat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, fog: false, toneMapped: false });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = 'horizonRidge';
      mesh.renderOrder = -900;
      mesh.matrixAutoUpdate = false;
      this.group.add(mesh);
      this.disposables.push(geo, mat);
    }
  }

  /**
   * The treeline: two instanced draws, mixed species, spread across three
   * depth bands from 34m to 118m.
   *
   * The previous version was a single cone silhouette painted with a flat
   * vertical gradient, all of it at the same distance — which is why it read as
   * cardboard. Three things fix that and none of them cost a draw call: the
   * geometry is shaded (see `coniferGeo`), the species alternate, and the near
   * band overlaps the far band so the forest has depth inside itself.
   */
  #buildForest(quality) {
    const rng = this.rng;
    const total = Math.round(210 * quality);
    const coniferCount = Math.round(total * 0.74);
    const broadCount = total - coniferCount;

    const place = (mesh, count, nearChance) => {
      for (let i = 0; i < count; i++) {
        const near = rng.next() < nearChance;
        const a = rng.range(0, Math.PI * 2);
        // Clumped in bands rather than a uniform ring, so the treeline has bays
        // and headlands and doesn't read as a printed border.
        const band = fbm2(Math.cos(a) * 2.4, Math.sin(a) * 2.4, 411, 3);
        // A third of the wood stands close in on the outer bank, where it can
        // overlap the wall and give the middle distance something to occlude.
        const t = clamp01(band * 0.7 + rng.next() * 0.6);
        // Nothing closer than 46m. Nearer than that a tree stands taller than
        // the wall it is meant to sit behind, and an unlit, unshadowed silhouette
        // object standing over the arena immediately reads as pasted on.
        const r = near ? lerp(46, 74, t) : lerp(66, 126, t);
        const x = Math.cos(a) * r, z = Math.sin(a) * r;
        const s = rng.range(0.62, 1.2) * lerp(1.1, 0.68, smoothstep(46, 126, r));
        _pos.set(x, this.terrain.heightAt(x, z) - 0.4, z);
        _eul.set(rng.range(-0.05, 0.05), rng.range(0, 6.28), rng.range(-0.05, 0.05));
        _quat.setFromEuler(_eul);
        _scl.set(s * rng.range(0.85, 1.15), s, s * rng.range(0.85, 1.15));
        _m4.compose(_pos, _quat, _scl);
        mesh.setMatrixAt(i, _m4);

        // Aerial perspective per instance: far trees wash toward the ridge
        // value, and the flank of the wood facing the sun stays warm.
        let da = a - SUN_AZ;
        while (da > Math.PI) da -= Math.PI * 2;
        while (da < -Math.PI) da += Math.PI * 2;
        const haze = smoothstep(52, 126, r);
        _col.set('#ffffff').lerp(_c2.set('#9db2c4'), haze * 0.78);
        _col.lerp(_c3.set('#ffcf95'), Math.pow(clamp01(Math.cos(da) * 0.5 + 0.5), 3) * 0.32);
        _col.multiplyScalar(lerp(1.0, 0.74, rng.next()));
        mesh.setColorAt(i, _col);
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
      this.group.add(mesh);
    };

    const mat = new THREE.MeshBasicMaterial({ vertexColors: true, fog: false, toneMapped: false });
    this.disposables.push(mat);

    const cGeo = coniferGeo(rng, rng.chance(0.5));
    const cMesh = new THREE.InstancedMesh(cGeo, mat, coniferCount);
    cMesh.name = 'treelineConifer';
    cMesh.castShadow = cMesh.receiveShadow = false;
    cMesh.renderOrder = -800;
    place(cMesh, coniferCount, 0.3);
    this.disposables.push(cGeo);

    const bGeo = broadleafGeo(rng);
    const bMesh = new THREE.InstancedMesh(bGeo, mat, broadCount);
    bMesh.name = 'treelineBroadleaf';
    bMesh.castShadow = bMesh.receiveShadow = false;
    bMesh.renderOrder = -800;
    place(bMesh, broadCount, 0.62);
    this.disposables.push(bGeo);
  }

  /**
   * Bare trees on the bank just outside the wall. Close enough to be lit by the
   * scene, and the only backdrop element that overlaps the wall silhouette —
   * which is exactly what stops the ring of stones reading as a flat cutout.
   */
  #buildDeadTrees(makeMat) {
    const rng = this.rng;
    const R = this.radius;
    const geo = deadTreeGeo(rng);
    const mat = makeMat({ color: '#ffffff', roughness: 0.92, metalness: 0.0, rim: 0.8, band: 0.3 });
    mat.vertexColors = true;
    mat.needsUpdate = true;

    // Sixteen, not eleven, and spread further up the bank. These are the only
    // things standing on the crest, and the crest is where the eye leaves the
    // arena — a bare lit slope there reads as a lighting seam, a slope with
    // silhouettes on it reads as ground going away from you.
    const count = 16;
    const mesh = new THREE.InstancedMesh(geo, mat, count);
    mesh.name = 'deadTrees';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 + rng.range(-0.34, 0.34);
      const r = R + rng.range(3.0, 19);
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      const s = rng.range(0.85, 1.5);
      _pos.set(x, this.terrain.heightAt(x, z) - 0.15, z);
      _eul.set(rng.range(-0.09, 0.09), rng.range(0, 6.28), rng.range(-0.09, 0.09));
      _quat.setFromEuler(_eul);
      _scl.set(s, s * rng.range(0.9, 1.3), s);
      _m4.compose(_pos, _quat, _scl);
      mesh.setMatrixAt(i, _m4);
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    this.group.add(mesh);
    this.disposables.push(geo, mat);
  }

  dispose() {
    for (const d of this.disposables) d.dispose?.();
    this.group.traverse((o) => { if (o.isInstancedMesh) o.dispose(); });
    this.group.removeFromParent();
  }
}
