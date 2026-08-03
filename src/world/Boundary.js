import * as THREE from 'three';
import { pillarGeo, stakeGeo, rockGeo, archGeo, torchGeo, bannerGeo } from './geometry.js';
import { addWindAttributes, applyWind } from './wind.js';

const _m4 = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _scl = new THREE.Vector3();
const _eul = new THREE.Euler();
const _col = new THREE.Color();
const _tintPick = new THREE.Color();
const _v = new THREE.Vector3();

/** Yaw that turns an object at (x,z) to face the middle of the arena. */
const faceCentre = (x, z) => Math.atan2(-x, -z);

function instance(geo, mat, placements, { cast = true, receive = true, name = '' } = {}) {
  const mesh = new THREE.InstancedMesh(geo, mat, placements.length);
  mesh.name = name;
  mesh.castShadow = cast;
  mesh.receiveShadow = receive;
  mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  for (let i = 0; i < placements.length; i++) {
    const p = placements[i];
    _pos.set(p.x, p.y, p.z);
    _eul.set(p.rx || 0, p.ry || 0, p.rz || 0);
    _quat.setFromEuler(_eul);
    _scl.set(p.sx ?? 1, p.sy ?? p.sx ?? 1, p.sz ?? p.sx ?? 1);
    _m4.compose(_pos, _quat, _scl);
    mesh.setMatrixAt(i, _m4);
    if (p.tint) {
      _col.set(p.tint);
      mesh.setColorAt(i, _col);
    }
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  mesh.computeBoundingSphere();
  return mesh;
}

/**
 * The ring that says "you fight here".
 *
 * It has to read as a wall in one glance from any angle, and it has to survive
 * being looked at for an hour. So: a broken circle of standing stones with
 * palisade stakes filling the gaps, two ruined arches for the skyline to break
 * against, banners for colour, torches for local light, and enough rubble at
 * the base that the stones look like they grew out of the ground rather than
 * being dropped onto it.
 *
 * Every element is instanced — the whole boundary is 8 draw calls.
 */
export class Boundary {
  constructor({ terrain, rng, radius, wallHeight }) {
    this.terrain = terrain;
    this.rng = rng;
    this.radius = radius;
    this.wallHeight = wallHeight;
    this.group = new THREE.Group();
    this.group.name = 'arenaBoundary';
    this.colliders = [];       // static circles: { x, z, r }
    this.torches = [];
    this.lights = [];
    this.flameMesh = null;     // one instanced quad for every torch flame
    this.disposables = [];
    this.occluders = [];       // fed to the terrain's baked contact shadows
  }

  build({ makeMat, stoneTex, woodTex, bannerTex, flameTex, windUniforms, quality = 1 }) {
    const rng = this.rng;
    const R = this.radius;
    const T = this.terrain;
    // The stone variants are modelled around a 4.5m wall; Config.arena.wallHeight
    // scales the whole ring rather than being a number nobody reads.
    const hs = this.wallHeight / 4.5;

    // Cool rim on the stone, warm rim on the wood. That split is what keeps the
    // ring reading as granite standing in front of a warm sky while the stakes
    // and torch posts stay in the same warm family as the dirt.
    const stoneMat = makeMat({
      color: '#ffffff', roughness: 0.93, metalness: 0.0,
      rim: 0.5, rimColor: '#cfe2f2', band: 0.28,
    });
    stoneMat.vertexColors = true;
    if (stoneTex) stoneMat.map = stoneTex;
    stoneMat.needsUpdate = true;

    const woodMat = makeMat({
      color: '#ffffff', roughness: 0.88, metalness: 0.0,
      rim: 0.45, rimColor: '#ffdfb4', band: 0.25,
    });
    woodMat.vertexColors = true;
    if (woodTex) woodMat.map = woodTex;
    woodMat.needsUpdate = true;

    this.disposables.push(stoneMat, woodMat);

    // --- where everything goes ---------------------------------------------
    const ringR = R + 0.45;
    const slots = Math.round((Math.PI * 2 * ringR) / 1.28);
    const torchSlots = new Set();
    const nTorch = 6;
    for (let i = 0; i < nTorch; i++) torchSlots.add(Math.floor((i / nTorch) * slots + slots * 0.13) % slots);

    const pillarPlace = [[], [], []];
    const stakePlace = [];
    const bannerAnchors = [];

    for (let i = 0; i < slots; i++) {
      const a = (i / slots) * Math.PI * 2;
      // Roughly a quarter of the ring is left open. A continuous palisade walls
      // the horizon off at eye level and the arena stops having a background at
      // all; real gaps let the treeline and the ridges through, which is where
      // every bit of the frame's depth comes from.
      const gap = rng.chance(0.26);
      if (gap) {
        // Palisade infill: two or three stakes leaning at slightly different
        // angles. Gaps in the stone are what stop the ring reading as a fence.
        const n = rng.int(2, 3);
        for (let k = 0; k < n; k++) {
          const aa = a + rng.range(-0.016, 0.016);
          const rr = ringR + rng.range(-0.28, 0.28);
          const x = Math.cos(aa) * rr, z = Math.sin(aa) * rr;
          stakePlace.push({
            x, y: T.heightAt(x, z) - 0.12, z,
            rx: rng.range(-0.11, 0.11), ry: rng.range(0, 6.28), rz: rng.range(-0.11, 0.11),
            sx: rng.range(0.85, 1.2), sy: rng.range(0.8, 1.25) * hs, sz: rng.range(0.85, 1.2),
          });
        }
        continue;
      }

      // Weighted variants: mostly the medium stone, with tall ones punctuating
      // the ring so the silhouette has a rhythm instead of a hedge line.
      const v = rng.next() < 0.18 ? 2 : rng.next() < 0.4 ? 1 : 0;
      const aa = a + rng.range(-0.012, 0.012);
      const rr = ringR + rng.range(-0.35, 0.3);
      const x = Math.cos(aa) * rr, z = Math.sin(aa) * rr;
      const sx = rng.range(0.82, 1.22);
      const p = {
        x, y: T.heightAt(x, z) - 0.25, z,
        // Lean: real standing stones settle. Tipping them toward the outside
        // keeps the inner face of the ring clean for the camera.
        rx: Math.sin(aa) * rng.range(-0.02, 0.09),
        ry: rng.range(0, 6.28),
        rz: -Math.cos(aa) * rng.range(-0.02, 0.09),
        sx,
        sy: rng.range(0.78, 1.3) * hs,
        sz: sx * rng.range(0.88, 1.12),
        // Per-stone tint. Without it eighty instances of three meshes read as
        // one repeated object; a spread of warm sandstone through cold granite
        // gives the ring a rhythm the eye can follow round.
        tint: new THREE.Color('#ffffff')
          .lerp(_tintPick.set(rng.chance(0.55) ? '#f0cb98' : '#9dafbd'), rng.range(0.12, 0.55))
          .multiplyScalar(rng.range(0.72, 1.14)),
      };
      pillarPlace[v].push(p);
      this.occluders.push({ x, z, r: 1.5, s: 0.42 });

      if (v === 2 && bannerAnchors.length < 5 && rng.chance(0.55)) {
        bannerAnchors.push({ a: aa, r: rr, x, z, top: p.y + 5.4 * p.sy * 0.72 });
      }

      if (torchSlots.has(i)) {
        const tr = R - 0.55;
        const tx = Math.cos(a) * tr, tz = Math.sin(a) * tr;
        this.torches.push({ x: tx, z: tz, y: T.heightAt(tx, tz) - 0.05, a });
      }
    }

    for (let v = 0; v < 3; v++) {
      if (!pillarPlace[v].length) continue;
      const geo = pillarGeo(rng, v);
      this.disposables.push(geo);
      const mesh = instance(geo, stoneMat, pillarPlace[v], { name: `wallPillar${v}` });
      this.group.add(mesh);
    }
    if (stakePlace.length) {
      const geo = stakeGeo(rng);
      this.disposables.push(geo);
      this.group.add(instance(geo, woodMat, stakePlace, { name: 'wallStakes' }));
    }

    this.#buildArches(stoneMat, rng);
    this.#buildRubble(stoneMat, rng, quality);
    this.#buildTorches(woodMat, flameTex, rng);
    if (bannerTex) this.#buildBanners(makeMat, bannerTex, bannerAnchors, windUniforms, rng);

    return this.group;
  }

  /**
   * Two collapsing arches on opposite sides. They are the tallest things in the
   * arena and the only ones with a hole in them, which makes them the natural
   * frame for the camera and an instant read of scale.
   */
  #buildArches(stoneMat, rng) {
    const R = this.radius;
    const geo = archGeo(rng);
    this.disposables.push(geo);
    const place = [];
    for (const a of [Math.PI * 0.34, Math.PI * 1.28]) {
      const r = R - 0.15;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      const yaw = faceCentre(x, z);
      const s = rng.range(1.05, 1.25);
      place.push({ x, y: this.terrain.heightAt(x, z) - 0.2, z, ry: yaw, rz: rng.range(-0.03, 0.03), sx: s, sy: s * rng.range(0.95, 1.15), sz: s });

      // The legs sit inside the wall line, so they need to actually stop you.
      const span = 1.62 * s;
      for (const side of [-1, 1]) {
        const lx = x + Math.cos(yaw) * span * side;
        const lz = z - Math.sin(yaw) * span * side;
        this.colliders.push({ x: lx, z: lz, r: 0.5 * s });
        this.occluders.push({ x: lx, z: lz, r: 1.8, s: 0.5 });
      }
    }
    this.group.add(instance(geo, stoneMat, place, { name: 'ruinedArches' }));
  }

  /** Rubble at the foot of the wall, plus a few boulders you can hide behind. */
  #buildRubble(stoneMat, rng, quality) {
    const R = this.radius;
    // Two sizes of rock, two levels of detail. The boulders and the wall debris
    // have a readable profile and keep the 80-triangle sphere; the 5cm grit
    // scattered over the fighting floor does not, and paying 80 triangles each
    // for two hundred of them was 15k triangles spent on nothing — most of the
    // arena's remaining budget, and the budget is what buys grass.
    const geo = rockGeo(9, 1);
    const gritGeo = rockGeo(9, 0);
    this.disposables.push(geo, gritGeo);
    const place = [];
    const grit = [];

    // Rubble picks up the colour of whatever it is lying in. Grey granite
    // pebbles scattered over warm dirt read as a field of cold dots — the
    // single most "programmer scatter" thing the arena floor was doing.
    const dust = () => new THREE.Color('#ffffff')
      .lerp(_tintPick.set('#e0b478'), rng.range(0.25, 0.7))
      .multiplyScalar(rng.range(0.72, 1.1));

    const smallCount = Math.round(150 * quality);
    for (let i = 0; i < smallCount; i++) {
      // Piled against the wall on both faces, thinning inward — debris falls
      // where the stones are, not evenly across a field.
      const a = rng.range(0, Math.PI * 2);
      const r = R + rng.gaussian(0.3, 1.5);
      if (r < 3) continue;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      const s = rng.range(0.13, 0.42);
      place.push({
        x, y: this.terrain.heightAt(x, z) + s * rng.range(0.1, 0.35), z,
        rx: rng.range(0, 6.28), ry: rng.range(0, 6.28), rz: rng.range(0, 6.28),
        sx: s * rng.range(0.8, 1.3), sy: s * rng.range(0.55, 0.9), sz: s * rng.range(0.8, 1.3),
        tint: dust(),
      });
    }

    // Loose grit across the fighting floor itself. It is what stops a large flat
    // surface reading as a texture swatch when the camera drops low, and at
    // twenty triangles a stone the count can go up rather than down.
    const pebbleCount = Math.round(460 * quality);
    for (let i = 0; i < pebbleCount; i++) {
      const a = rng.range(0, Math.PI * 2);
      const r = Math.sqrt(rng.next()) * (R - 2);
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      // Pebbles survive where feet don't grind them into the dirt.
      if (rng.next() > 0.25 + this.terrain.wearAt(x, z) * 0.85) continue;
      const s = rng.range(0.045, 0.16);
      grit.push({
        x, y: this.terrain.heightAt(x, z) + s * rng.range(0.05, 0.3), z,
        rx: rng.range(0, 6.28), ry: rng.range(0, 6.28), rz: rng.range(0, 6.28),
        sx: s * rng.range(0.8, 1.4), sy: s * rng.range(0.5, 0.85), sz: s * rng.range(0.8, 1.4),
        tint: dust(),
      });
    }

    // Boulders: real obstacles, placed only in the outer third so they never
    // clutter the middle where the fighting reads.
    for (let i = 0; i < 7; i++) {
      const a = rng.range(0, Math.PI * 2);
      const r = rng.range(R * 0.55, R - 2.4);
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      const s = rng.range(0.62, 1.05);
      place.push({
        x, y: this.terrain.heightAt(x, z) + s * 0.28, z,
        rx: rng.range(-0.3, 0.3), ry: rng.range(0, 6.28), rz: rng.range(-0.3, 0.3),
        sx: s * 1.15, sy: s * rng.range(0.7, 1.0), sz: s * 1.15,
        tint: dust(),
      });
      this.colliders.push({ x, z, r: s * 0.95 });
      this.occluders.push({ x, z, r: s * 2.6, s: 0.5 });
    }

    this.group.add(instance(geo, stoneMat, place, { name: 'wallRubble' }));
    if (grit.length) {
      this.group.add(instance(gritGeo, stoneMat, grit, { cast: false, name: 'floorGrit' }));
    }
  }

  /**
   * Torches. The point lights are the only local light in the scene, and they
   * are what makes the arena feel enclosed after the key light drops behind the
   * wall — a warm falloff on the inner faces of the stones.
   */
  #buildTorches(woodMat, flameTex, rng) {
    if (!this.torches.length) return;
    const geo = torchGeo(rng);
    this.disposables.push(geo);
    const h = geo.userData.torchHeight ?? 2.1;

    const place = this.torches.map((t) => ({
      x: t.x, y: t.y, z: t.z,
      ry: rng.range(0, 6.28),
      rx: rng.range(-0.04, 0.04), rz: rng.range(-0.04, 0.04),
      sx: 1, sy: rng.range(0.94, 1.1), sz: 1,
    }));
    this.group.add(instance(geo, woodMat, place, { name: 'wallTorches' }));

    const flameMat = new THREE.MeshBasicMaterial({
      map: flameTex,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      // Additive fire must bypass tone mapping or bloom never sees it as hot.
      toneMapped: false,
      fog: false,
    });
    this.disposables.push(flameMat);
    const flameGeo = new THREE.PlaneGeometry(0.52, 0.78);
    flameGeo.translate(0, 0.3, 0);
    this.disposables.push(flameGeo);

    // One instanced quad for every flame in the arena. Six separate meshes was
    // six draw calls for six transparent 0.5m quads — a quarter of the entire
    // boundary's budget spent on the cheapest thing in it.
    const flames = new THREE.InstancedMesh(flameGeo, flameMat, this.torches.length);
    flames.name = 'torchFlames';
    flames.renderOrder = 6;
    flames.frustumCulled = false;
    flames.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    flames.castShadow = flames.receiveShadow = false;
    this.group.add(flames);
    this.flameMesh = flames;

    for (let i = 0; i < this.torches.length; i++) {
      const t = this.torches[i];
      const top = t.y + h * place[i].sy;

      const light = new THREE.PointLight('#ff8a34', 9, 15, 2);
      light.position.set(t.x, top + 0.35, t.z);
      // Six shadow-casting point lights would cost more than the rest of the
      // scene combined; the torches sell themselves on falloff and flicker.
      light.castShadow = false;
      this.group.add(light);
      this.lights.push(light);

      t.top = top;
      t.phase = rng.range(0, 100);
      t.baseIntensity = rng.range(7.5, 10.5);
      this.colliders.push({ x: t.x, z: t.z, r: 0.28 });
      this.occluders.push({ x: t.x, z: t.z, r: 1.1, s: 0.35 });
    }
  }

  /** Banners nailed to the tallest stones, rippling on the shared wind. */
  #buildBanners(makeMat, bannerTex, anchors, windUniforms, rng) {
    if (!anchors.length) return;
    const H = 2.1;
    const geo = addWindAttributes(bannerGeo(1.15, H), anchors.length, rng, [0.75, 1.25]);
    this.disposables.push(geo);

    const mat = makeMat({ color: '#ffffff', roughness: 0.95, metalness: 0.0, rim: 0.6, band: 0.25 });
    mat.vertexColors = true;
    mat.map = bannerTex;
    mat.side = THREE.DoubleSide;
    // Cut the tatters out of the silhouette rather than fading them: a soft
    // alpha edge on cloth reads as a rendering mistake at this art direction.
    mat.transparent = false;
    mat.alphaTest = 0.5;
    mat.needsUpdate = true;
    applyWind(mat, windUniforms, { height: H, amp: 0.16, speed: 1.35, key: 'banner' });
    this.disposables.push(mat);

    const place = anchors.map((an) => {
      const inward = 0.62;
      const x = an.x - Math.cos(an.a) * inward;
      const z = an.z - Math.sin(an.a) * inward;
      return { x, y: an.top, z, ry: faceCentre(x, z), sx: rng.range(0.9, 1.15), sy: rng.range(0.9, 1.2), sz: 1 };
    });
    const mesh = instance(geo, mat, place, { cast: false, receive: true, name: 'wallBanners' });
    mesh.frustumCulled = false;
    this.group.add(mesh);
    this.banners = mesh;
  }

  /**
   * Flicker. Two sine rates plus a rare guttering dip, so the light never
   * settles into a visible loop and occasionally does something you notice.
   */
  update(dt, time, camera) {
    for (let i = 0; i < this.torches.length; i++) {
      const t = this.torches[i];
      const p = t.phase;
      const fast = Math.sin(time * 11.3 + p * 3.1);
      const slow = Math.sin(time * 3.7 + p * 1.7);
      const gutter = Math.max(0, Math.sin(time * 0.9 + p) - 0.86) * 5.5;
      const k = 0.82 + fast * 0.09 + slow * 0.09 - gutter * 0.4;

      const light = this.lights[i];
      light.intensity = t.baseIntensity * k;
      // Sub-centimetre positional jitter: shadows and falloff shift just enough
      // to feel like a live flame rather than a modulated bulb.
      light.position.set(
        t.x + fast * 0.02,
        t.top + 0.35 + slow * 0.03,
        t.z + slow * 0.02,
      );

      // Billboard around Y only — a fully camera-aligned quad would visibly
      // roll when the camera pitches, and fire doesn't do that.
      _pos.set(t.x + fast * 0.012, t.top + 0.05 + Math.abs(slow) * 0.02, t.z + slow * 0.012);
      let yaw = 0;
      if (camera) {
        _v.subVectors(camera.position, _pos);
        yaw = Math.atan2(_v.x, _v.z);
      }
      _eul.set(0, yaw, 0);
      _quat.setFromEuler(_eul);
      const s = 0.86 + fast * 0.12 + slow * 0.1 - gutter * 0.35;
      _scl.set(s * (0.94 + slow * 0.06), s * (1.06 + fast * 0.09), s);
      _m4.compose(_pos, _quat, _scl);
      this.flameMesh.setMatrixAt(i, _m4);
    }
    if (this.flameMesh) this.flameMesh.instanceMatrix.needsUpdate = true;
  }

  dispose() {
    for (const d of this.disposables) d.dispose?.();
    this.group.traverse((o) => {
      if (o.isInstancedMesh) o.dispose();
    });
    this.group.removeFromParent();
  }
}
