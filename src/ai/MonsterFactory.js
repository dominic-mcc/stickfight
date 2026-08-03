import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { KIND } from './Kinds.js';
import { clamp01 } from './Util.js';

/**
 * Every monster in the game is built here out of primitives — no external
 * meshes. The rules that make code-built creatures read as *characters* rather
 * than as piles of spheres, and which this file follows deliberately:
 *
 *  1. **Wrong proportions.** One dominant mass plus one absurd feature. The
 *     stilt is 80% leg, the runt is 70% mouth, the baron is 50% shoulder.
 *  2. **Something must stick OUT.** A round thing is a blob at 20 metres no
 *     matter how nicely it is shaded. Every kind gets at least one appendage
 *     that breaks the bounding sphere — ears, stalks, a beak, a plume, a hat —
 *     because the silhouette is the only thing that survives distance.
 *  3. **Asymmetry.** Left and right are never the same size. The eyes differ,
 *     the pauldrons differ, one leg is a touch longer. Symmetry reads as
 *     "programmer art"; a 15% difference reads as "designed".
 *  4. **Something floppy.** Antennae, sleeves, plumes, ears — secondary motion
 *     is most of the perceived animation quality.
 *  5. **No monochrome bodies.** A single flat colour over a whole creature is
 *     what makes procedural geometry read as procedural. Every body is painted
 *     — belly lighter, dorsal darker — straight into the vertex stream.
 *
 * ## Draw-call discipline
 *
 * Seven of these can be on screen at once against a 150-call frame budget, and
 * measurement said monsters were the entire problem: 15-22 calls each, because
 * every colour meant a new material and every material meant a new mesh.
 *
 * The fix is **vertex colours**. `makeMaterial({ vertexColors: true })` gives one
 * material per *surface class* (skin / plate / cloth / eye) instead of one per
 * hue, and once colour lives in the geometry every part that shares a transform
 * can be merged into one buffer regardless of what colour it is. A Gnash is now
 * skull+cavity+teeth in ONE draw where it used to be three.
 *
 * The rule that follows from it: **a mesh exists only if it moves relative to
 * its parent.** If it doesn't move, it is vertices in the parent's buffer.
 * Everything else — teeth, drips, studs, belts, visors, tusks, hair — is baked.
 *
 * And still: **at most two shadow casters per monster.** A caster costs a second
 * draw in the shadow pass, and nobody has ever noticed that a monster's left ear
 * is missing from its shadow.
 */

const _m4 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _col = new THREE.Color();
const _a = new THREE.Color();
const _b = new THREE.Color();
const _d = new THREE.Color();
const _sh = new THREE.Color();

export class MonsterFactory {
  constructor(ctx) {
    this.ctx = ctx;
    this.geos = new Map();
    this.mats = new Map();
    this.glows = new Map();
  }

  // --- resources -----------------------------------------------------------

  geo(key, make) {
    let g = this.geos.get(key);
    if (!g) { g = make(); this.geos.set(key, g); }
    return g;
  }

  sphere(r, w = 14, h = 10) { return this.geo(`sp${r}|${w}|${h}`, () => new THREE.SphereGeometry(r, w, h)); }
  box(x, y, z) { return this.geo(`bx${x}|${y}|${z}`, () => new THREE.BoxGeometry(x, y, z)); }
  cyl(rt, rb, h, s = 10) { return this.geo(`cy${rt}|${rb}|${h}|${s}`, () => new THREE.CylinderGeometry(rt, rb, h, s)); }
  cone(r, h, s = 9) { return this.geo(`cn${r}|${h}|${s}`, () => new THREE.ConeGeometry(r, h, s)); }
  torus(r, t, s = 12) { return this.geo(`to${r}|${t}|${s}`, () => new THREE.TorusGeometry(r, t, 8, s)); }

  /** Sphere pushed around by a cheap 3-axis sine field — organic, seam-safe. */
  lump(r, amp, freq, seed, w = 16, h = 12) {
    return this.geo(`lp${r}|${amp}|${freq}|${seed}|${w}|${h}`, () => {
      const g = new THREE.SphereGeometry(r, w, h);
      const p = g.attributes.position;
      for (let i = 0; i < p.count; i++) {
        const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
        // position-driven, so duplicated seam vertices displace identically
        const n = Math.sin(x * freq + seed) * Math.sin(y * freq * 1.31 + seed * 1.7) *
                  Math.sin(z * freq * 0.87 + seed * 2.3);
        const k = 1 + amp * n;
        p.setXYZ(i, x * k, y * k, z * k);
      }
      g.computeVertexNormals();
      return g;
    });
  }

  /**
   * A teardrop: sphere with the lower half pulled out and the top pinched in.
   * `pear = 1` is a full pear, `0` is a sphere. This is the single cheapest way
   * to stop a blob reading as a ball.
   */
  pear(r, pear, amp, seed, w = 16, h = 13) {
    return this.geo(`pr${r}|${pear}|${amp}|${seed}|${w}|${h}`, () => {
      const g = new THREE.SphereGeometry(r, w, h);
      const p = g.attributes.position;
      for (let i = 0; i < p.count; i++) {
        const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
        const t = y / r;                       // -1 bottom .. 1 top
        // widen the bottom third, pinch the top third
        const swell = 1 + pear * (0.42 * (1 - t) * (1 - t) * 0.5 - 0.3 * Math.max(0, t) ** 1.6);
        const n = Math.sin(x * 4.1 + seed) * Math.sin(z * 3.6 + seed * 1.9);
        const k = swell * (1 + amp * n);
        p.setXYZ(i, x * k, y * (1 + pear * 0.06), z * k);
      }
      g.computeVertexNormals();
      return g;
    });
  }

  /**
   * Merge `{ g, p, r, s, c, paint }` parts into one buffer, baking each part's
   * colour into a `color` attribute.
   *
   * This is the whole draw-call strategy in one function: colour stops being a
   * material (and therefore a mesh) and becomes geometry. `c` is a flat sRGB hex
   * for the part; `paint(x, y, z, col)` optionally varies it per vertex, in the
   * merged geometry's own space, which is how bodies get a lighter belly and a
   * darker dorsal without a second material or a texture.
   *
   * Callers must key by palette variant — the colours are baked in, so a cached
   * geometry can no longer be shared between two palettes of the same kind.
   */
  mergedC(key, build) {
    return this.geo(`mc${key}`, () => {
      const parts = build();
      const list = [];
      for (const it of parts) {
        const g = it.g.clone();
        _e.set(it.r?.[0] ?? 0, it.r?.[1] ?? 0, it.r?.[2] ?? 0);
        _q.setFromEuler(_e);
        _v.set(it.p?.[0] ?? 0, it.p?.[1] ?? 0, it.p?.[2] ?? 0);
        _s.set(it.s?.[0] ?? 1, it.s?.[1] ?? 1, it.s?.[2] ?? 1);
        g.applyMatrix4(_m4.compose(_v, _q, _s));
        colorize(g, it.c ?? '#ffffff', it.paint);
        list.push(g);
      }
      const out = mergeGeometries(list, false);
      for (const g of list) g.dispose();
      return out ?? list[0];
    });
  }

  /**
   * Merge a list of `{ g, p:[x,y,z], r:[x,y,z], s:[x,y,z] }` into one geometry,
   * without vertex colours. Used for the few single-colour clusters left (the
   * telegraph rig, the surprise mark) where a colour attribute would be dead
   * weight.
   */
  merged(key, build) {
    return this.geo(`mg${key}`, () => {
      const parts = build();
      const list = [];
      for (const it of parts) {
        const g = it.g.clone();
        _e.set(it.r?.[0] ?? 0, it.r?.[1] ?? 0, it.r?.[2] ?? 0);
        _q.setFromEuler(_e);
        _v.set(it.p?.[0] ?? 0, it.p?.[1] ?? 0, it.p?.[2] ?? 0);
        _s.set(it.s?.[0] ?? 1, it.s?.[1] ?? 1, it.s?.[2] ?? 1);
        g.applyMatrix4(_m4.compose(_v, _q, _s));
        list.push(g);
      }
      const out = mergeGeometries(list, false);
      for (const g of list) g.dispose();
      return out ?? list[0];
    });
  }

  mat(key, spec) {
    let m = this.mats.get(key);
    if (m) return m;
    const rs = this.ctx.get('render');
    if (rs?.makeMaterial) {
      m = rs.makeMaterial(spec);
    } else {
      // Only reached if rendering hasn't registered — the game still boots and
      // still looks like something, just without the shared stylized treatment.
      m = new THREE.MeshStandardMaterial({
        color: new THREE.Color(spec.color),
        roughness: spec.roughness ?? 0.7,
        metalness: spec.metalness ?? 0,
        vertexColors: !!spec.vertexColors,
      });
    }
    if (spec.side) m.side = spec.side;
    this.mats.set(key, m);
    return m;
  }

  /**
   * A **surface class**: one material shared by every monster of every palette
   * that uses this kind of surface. Colour comes from the vertex stream, so a
   * green Gloop and a teal Gloop are the same material and — more importantly —
   * a Gloop's skin, belly, teeth, tongue and mouth lining are too.
   */
  vmat(key, spec) {
    return this.mat(`v|${key}`, { ...spec, color: '#ffffff', vertexColors: true });
  }

  /**
   * Unlit additive material for charge-up shells, telegraph rings and the
   * surprise mark. These are VFX-class overlays, not shaded surfaces, so they
   * are intentionally not routed through makeMaterial — they must stay flat and
   * bloom-hot regardless of the lighting rig.
   */
  glowMat(color, opacity = 1) {
    const m = new THREE.MeshBasicMaterial({
      color: new THREE.Color(color),
      transparent: true,
      opacity,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
      side: THREE.DoubleSide,
    });
    return m;
  }

  /**
   * Register a mesh as "detail": something worth a draw call up close and
   * worth nothing at all beyond ~11 metres. Most former detail meshes are now
   * merged into their parent and need no culling at all; what is left is the
   * handful that genuinely has to stay separate. `animateCommon` flips them off
   * the moment perf reports a far LOD.
   */
  detail(parts, ...meshes) {
    (parts.detail ??= []).push(...meshes);
    return meshes[0];
  }

  // --- small builders ------------------------------------------------------

  mesh(g, m, x = 0, y = 0, z = 0, shadow = false) {
    const o = new THREE.Mesh(g, m);
    o.position.set(x, y, z);
    o.castShadow = shadow;
    o.matrixAutoUpdate = true;
    return o;
  }

  /** The shared eye surface: white, lid and any sclera tint, all vertex-coloured. */
  eyeMat() {
    return this.vmat('eye', { roughness: 0.26, metalness: 0, rim: 1.4, band: 0.16 });
  }

  pupilMat() {
    return this.mat('pupil', { color: '#14101a', roughness: 0.18, metalness: 0, rim: 1.1, band: 0.1 });
  }

  /**
   * A googly eye, as exactly **two** meshes: the ball (with its lid cap baked
   * in) and the pupil that slides around inside it.
   *
   * The pupil is deliberately huge — 56% of the eye radius. Small pupils read as
   * "sphere with a dot"; big ones read as a cartoon character, and they are what
   * makes the sprung tracking legible from across the arena.
   *
   * The lid used to be a third mesh that rotated to blink. It is now welded to
   * the ball at its rest ("unimpressed") angle and blinking is a vertical squash
   * of the whole eye — which is what the lidless kinds already did, is
   * indistinguishable at gameplay distance, and saves a draw call per eyeball.
   * The cap still matters: an uncapped ball seen from behind is a white golf
   * ball stuck to the creature.
   */
  eye(r, lidColor, glare = 0, lid = true) {
    const g = new THREE.Group();
    // Dark enough to read as an eyelid rather than as more skin, and shallow
    // enough (below) that the sclera still owns most of the ball head-on.
    const shade = `#${new THREE.Color(lidColor).multiplyScalar(0.34).getHexString()}`;
    // The back of a googly eye is the *back of a golf ball*. On a kind whose
    // eyes ride on stalks above the body — Gloop — that is two bright white
    // spheres dominating the rear silhouette, competing with the creature. The
    // sclera is shaded toward the lid colour behind the equator, so from behind
    // the eyes go quiet and the sail and the tail get the read instead.
    _sh.set(shade);
    const backShade = (x, y, z, c) => c.lerp(_sh, clamp01(z / r * 1.35 - 0.08) * 0.95);
    const white = this.mesh(this.mergedC(`eyeBall${r}|${lid ? shade : 'n'}|${glare.toFixed(2)}`, () => {
      const out = [{ g: this.sphere(r, 14, 10), s: [1, 1.05, 0.9], c: '#f6f2e6', paint: backShade }];
      if (lid) {
        out.push({
          g: this.geo(`lid${r}`, () =>
            new THREE.SphereGeometry(r * 1.06, 14, 8, 0, Math.PI * 2, 0, Math.PI * 0.44)),
          r: [glare, 0, 0], s: [1, 1.02, 0.96], c: shade,
        });
      }
      return out;
    }), this.eyeMat());
    g.add(white);

    // pupil + a fixed glint would be merged here too, except the pupil is the
    // one part of an eye that has to move on its own
    const pupil = this.mesh(this.sphere(r * 0.56, 12, 9), this.pupilMat(), 0, 0, -r * 0.66);
    pupil.scale.set(1, 1.14, 0.72);
    g.add(pupil);

    return { group: g, pupil, lid: null, white, r, lidBase: 0 };
  }

  /**
   * Both eyes of a face that shares one rigid parent, as **two** meshes total:
   * one merged pair of balls, one merged pair of pupils.
   *
   * Kinds whose eyes sit on the same skull (the stilt, the runt, the totem) do
   * not need two independent eyeballs — they blink together and they look at the
   * same thing. Only the Gloop, whose eyes are on two wildly mismatched wobbling
   * stalks, gets a full assembly per eye, because for the Gloop that mismatch is
   * the entire character.
   *
   * The returned pair of eye handles deliberately alias the same meshes, so the
   * shared `applyPupil`/`setLid` path in Brains works unchanged.
   */
  eyePair(specs, lidColor) {
    const [A, B] = specs;
    const cx = (A.x + B.x) * 0.5, cy = (A.y + B.y) * 0.5, cz = (A.z + B.z) * 0.5;
    const rAvg = (A.r + B.r) * 0.5;
    const key = `${A.r}|${A.x}|${A.y}|${A.z}|${B.r}|${B.x}|${B.y}|${B.z}`;

    // pivot at the midpoint of the two eyes, so a blink squashes both about
    // their shared centre instead of sliding them down the face
    const group = new THREE.Group();
    group.position.set(cx, cy, cz);

    const whites = this.mesh(this.mergedC(`eyesW${key}`, () => [
      { g: this.sphere(A.r, 14, 10), p: [A.x - cx, A.y - cy, A.z - cz], s: [1, 1.05, 0.9], c: '#f6f2e6' },
      { g: this.sphere(B.r, 14, 10), p: [B.x - cx, B.y - cy, B.z - cz], s: [1, 1.05, 0.9], c: '#f6f2e6' },
    ]), this.eyeMat());
    group.add(whites);

    const pupils = this.mesh(this.mergedC(`eyesP${key}`, () => [
      { g: this.sphere(A.r * 0.56, 12, 9), p: [A.x - cx, A.y - cy, A.z - cz - A.r * 0.66], s: [1, 1.14, 0.72], c: '#14101a' },
      { g: this.sphere(B.r * 0.56, 12, 9), p: [B.x - cx, B.y - cy, B.z - cz - B.r * 0.66], s: [1, 1.14, 0.72], c: '#14101a' },
    ]), this.eyeMat());
    group.add(pupils);

    const mk = () => ({ group, pupil: pupils, lid: null, white: whites, r: rAvg, lidBase: 0, shared: true });
    return { group, whites, pupils, eyes: [mk(), mk()] };
  }

  /**
   * Floating "!" that pops over a monster's head during its double-take and
   * again the instant it wins its turn to attack.
   *
   * Two things were wrong with the old one and both showed up in capture. It was
   * built from two plain boxes, so face-on it read as "rectangle above square"
   * rather than as a punctuation mark; and it was only yaw-corrected against the
   * *monster*, never against the camera, so from the side you saw a 12cm-thick
   * slab edge-on — a plain untextured coloured quad hanging in mid-air. It is
   * now a tapered glyph with a dark badge behind it, and `animateCommon`
   * billboards it at the camera every frame.
   */
  bang(color = '#ffe14a') {
    const g = new THREE.Group();

    const glyphGeo = this.merged('bangGlyph', () => [
      // square prism turned 45°: a tapered diamond section reads as an inked
      // stroke from any angle, where a box reads as a box
      { g: this.cyl(0.052, 0.1, 0.4, 4), p: [0, 0.3, 0], r: [0, Math.PI * 0.25, 0] },
      { g: this.cyl(0.082, 0.082, 0.08, 10), p: [0, 0.03, 0], r: [Math.PI / 2, 0, 0] },
    ]);

    // Deliberately NOT additive. An additive glyph over a bright bloom-heavy
    // floor is a smear; a solid mark with a dark outline is a comic-book beat.
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(color), transparent: true, opacity: 1,
      depthWrite: false, toneMapped: false, side: THREE.DoubleSide,
    });
    const outlineMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color('#1a1020'), transparent: true, opacity: 1,
      depthWrite: false, toneMapped: false, side: THREE.DoubleSide,
    });

    const outline = new THREE.Mesh(glyphGeo, outlineMat);
    outline.scale.set(1.7, 1.15, 1.7);
    // pushed away from the viewer along the mark's own +Z, which `animateCommon`
    // keeps pointed at the camera
    outline.position.set(0, 0.03, -0.02);
    outline.renderOrder = 4;
    const glyph = new THREE.Mesh(glyphGeo, mat);
    glyph.renderOrder = 5;

    g.add(outline, glyph);
    g.visible = false;
    g.userData.mat = mat;
    g.userData.outlineMat = outlineMat;
    return g;
  }

  /**
   * The telegraph rig: a hazard ring on the ground showing the threatened area,
   * a countdown disc that fills it, a chevron pointing where the blow lands, and
   * a charge orb at the business end of the attack. Every element is unit-sized
   * and scaled per monster, so the whole game shares four geometries.
   *
   * The ring is built as alternating wedges rather than a smooth annulus: a
   * broken ring reads as a *warning* (and as roadworks, which is the joke of
   * this game) where a smooth one reads as decoration.
   */
  telegraph(color) {
    const g = new THREE.Group();

    const ringMat = this.glowMat(color, 0.85);
    const ringGeo = this.geo('teleHazard', () => {
      const list = [];
      const N = 12;
      for (let i = 0; i < N; i++) {
        const a0 = (i / N) * Math.PI * 2;
        const seg = new THREE.RingGeometry(0.78, 1.0, 3, 1, a0, (Math.PI * 2 / N) * 0.56);
        list.push(seg);
      }
      const out = mergeGeometries(list, false);
      for (const s of list) s.dispose();
      return out;
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.035;   // above the ground plane, below any prop
    ring.renderOrder = 2;

    // The fill is the countdown: it grows to meet the ring exactly as the
    // attack releases, so "when" is as readable as "where".
    const fillMat = this.glowMat(color, 0.25);
    const fill = new THREE.Mesh(this.geo('teleFill', () => new THREE.CircleGeometry(1.0, 44)), fillMat);
    fill.rotation.x = -Math.PI / 2;
    fill.position.y = 0.03;
    fill.renderOrder = 1;

    // Three chevrons pointing along the attack direction. Direction is half the
    // information in a telegraph and a circle carries none of it.
    const chevMat = this.glowMat(color, 0.7);
    const chevGeo = this.geo('teleChev', () => {
      const list = [];
      for (let i = 0; i < 3; i++) {
        const s = 1 - i * 0.16;
        const wedge = new THREE.RingGeometry(0.34 + i * 0.2, 0.44 + i * 0.2, 2, 1,
          Math.PI * 0.5 - 0.36, 0.72);
        wedge.scale(s, s, 1);
        list.push(wedge);
      }
      const out = mergeGeometries(list, false);
      for (const w of list) w.dispose();
      return out;
    });
    const chev = new THREE.Mesh(chevGeo, chevMat);
    chev.rotation.x = -Math.PI / 2;
    chev.position.y = 0.04;
    chev.renderOrder = 3;

    const orbMat = this.glowMat(color, 0.9);
    const orb = new THREE.Mesh(this.geo('orb', () => new THREE.IcosahedronGeometry(0.2, 1)), orbMat);
    orb.renderOrder = 2;

    g.add(ring, fill, chev, orb);
    g.visible = false;
    return { group: g, ring, fill, chev, orb, ringMat, fillMat, chevMat, orbMat };
  }

  /**
   * Additive duplicate of a body mesh, parented to it so it inherits every bit
   * of squash animation for free. Invisible until a windup starts.
   */
  shell(host, color, scale = 1.07) {
    const mat = this.glowMat(color, 0);
    const s = new THREE.Mesh(host.geometry, mat);
    s.scale.setScalar(scale);
    s.visible = false;
    s.renderOrder = 1;
    host.add(s);
    return { mesh: s, mat };
  }

  // --- kinds ---------------------------------------------------------------

  build(kind, pal, variant, rng) {
    switch (kind) {
      case KIND.BLOB: return this.buildBlob(pal, variant, rng);
      case KIND.STILT: return this.buildStilt(pal, variant, rng);
      case KIND.RUNT: return this.buildRunt(pal, variant, rng);
      case KIND.BARON: return this.buildBaron(pal, variant, rng);
      case KIND.TOTEM: return this.buildTotem(pal, variant, rng);
      default: return this.buildBlob(pal, variant, rng);
    }
  }

  /**
   * GLOOP — a pear of jelly with two enormous, wildly mismatched eye stalks.
   *
   * The stalks are longer than the body is tall. That is the whole design: from
   * 25 metres you see a fat teardrop with two wobbling lollipops above it, which
   * is a shape no other kind in the roster owns, and it telegraphs "this thing
   * is stupid" before it has done anything.
   *
   * The back used to be the weakness: all the character — mouth, fangs, belly —
   * faced forward, so from behind Gloop was a smooth balloon carrying two
   * lollipops. It now has a ridged dorsal mantle in the accent colour and a
   * curled tail nub that breaks the outline, and the body is painted rather than
   * flat, so the rear three-quarter view reads as a creature from any angle.
   *
   * 9 meshes, 1 shadow caster.
   */
  buildBlob(pal, v, rng) {
    const root = new THREE.Group();
    const parts = {};
    /*
     * ONE material for the whole creature. Skin, belly, teeth, tongue, mouth
     * lining and stalks are all colours in the vertex stream.
     *
     * Roughness was 0.36 with metalness 0.03 and rim 1.5, and a turntable made
     * the cost obvious: a 1m convex ball at that roughness under an outdoor key
     * grows a specular hotspot the size of its own belly, and the rim wraps the
     * rest. Every value painted into the vertex stream — the dorsal, the stripe,
     * the mottling, the belly — was being multiplied into white. The creature
     * did not read as a balloon because of its shape; it read as a balloon
     * because it was polished like one. Jelly is diffuse and slightly waxy.
     */
    const surf = this.vmat('blobSurf', { roughness: 0.72, metalness: 0, rim: 0.95, band: 0.5 });

    // squash pivot at the feet: scaling from the ground is what makes a squash
    // read as weight rather than as the whole thing shrinking
    const pivot = new THREE.Group();
    root.add(pivot);
    parts.pivot = pivot;

    /*
     * The paint job, and the reason the rear view used to fail.
     *
     * Gloop's dorsal used to shade toward `pal.accent`, and on all three of its
     * palettes accent is a near-neighbour of body (green on green, teal on teal).
     * So the back was ONE flat value across a smooth convex surface with no
     * feature on it — a balloon, exactly as the review said. Three things fix it,
     * all of them free because they live in the same merged buffer:
     *
     *   1. a genuinely dark `dorsal` colour, two stops down and hue-shifted;
     *   2. a hard-edged accent *stripe* between dorsal and body, so the back has
     *      a three-value read instead of a gradient;
     *   3. irregular mottling from a 3-axis sine field, which is what stops any
     *      convex procedural surface from reading as moulded plastic.
     */
    _a.set(pal.belly); _b.set(pal.accent); _d.set(pal.dorsal ?? pal.accent);
    const paintBody = (x, y, z, c) => {
      // blotches first, so the darker passes ride over them rather than under
      const blot = Math.sin(x * 8.3 + 0.4) * Math.sin(y * 6.9 + 1.1) * Math.sin(z * 7.7 + 2.2);
      c.multiplyScalar(1 - clamp01(blot * 2.4 - 0.5) * 0.34);
      // The accent stripe: a narrow band that runs the flank where the back rolls
      // over into the body. A band has an edge; a gradient does not, and edges
      // are what the eye finds at twenty metres.
      const roll = z * 1.5 + y * 0.9;
      c.lerp(_b, clamp01(1 - Math.abs(roll - 0.16) * 4.5) * 0.9);
      // Dorsal shading is the loud half — it is what the rear view lives on, so
      // it is driven all the way to the dorsal colour rather than 60% of the way.
      c.lerp(_d, clamp01((roll - 0.30) * 1.5));
      // The pale underside is a *rim*, not a face. Pushed low and weak: at the
      // strength it was first authored the whole front of the body washed out to
      // boiled-egg cream and Gloop stopped reading as a vivid green jelly.
      c.lerp(_a, clamp01(-z * 1.5 - y * 2.6 - 0.55) * 0.5);
    };
    const dorsal = pal.dorsal ?? pal.accent;

    /*
     * The dorsal sail: five blades of graduated height standing off the spine,
     * fanning from near-vertical at the shoulder to near-horizontal over the
     * rump. Each is placed on the pear's real surface (see the R(y) table below)
     * and pushed out along its own axis, so ~70% of each blade is outside the
     * skin — which is the only part that does anything for a silhouette.
     *
     * They are cones squashed to 0.36 in X: a fin, not a spike. A row of spikes
     * reads as "dinosaur"; a graduated sail reads as "this thing is a slug and
     * it is annoyed", which is the character.
     */
    const SAIL = [
      // [y, z, tilt, height, radius, rollOff]
      [0.528, 0.452, 0.45, 0.56, 0.175, 0.46],
      [0.415, 0.629, 0.72, 0.82, 0.235, -0.54],
      [0.230, 0.754, 0.98, 0.90, 0.255, 0.40],
      [-0.011, 0.908, 1.25, 0.72, 0.205, -0.58],
      [-0.233, 0.892, 1.50, 0.48, 0.150, 0.50],
    ];

    /*
     * Every feature below is placed against the pear's ACTUAL surface, not
     * against the sphere it started as. That distinction turned out to be the
     * whole reason Gloop read as a featureless bag from every angle: `pear()`
     * swells the lower body to 1.36× at the mouth's latitude, so a grin authored
     * at z = -0.52 sat 28cm *inside* a surface that is at z = -0.80 — and so did
     * the belly plate, all four fangs, and every drip. The creature had a face
     * the entire time; none of it was outside the skin.
     *
     * Surface radius at height y:  R(y) = 0.62 · √(1-t²) · k(t),  t = y/0.657
     *   k(t) = 1 + 0.21(1-t)²           below the equator (the swell)
     *   k(t) = 1 - 0.3·t^1.6            above it (the pinch)
     * Values used here: R(-0.30)≈0.80  R(-0.14)≈0.80  R(0.07)≈0.61  R(0.25)≈0.54
     */
    const body = this.mesh(this.mergedC(`blobBody|${v}`, () => {
      const out = [
      { g: this.pear(0.62, 1.0, 0.06, 1.7, 18, 14), c: pal.body, paint: paintBody },
      /*
       * The snout. Gloop's grin was authored at z = -0.52 against a pear whose
       * surface at that latitude is at z = -0.79, so the mouth, the tongue and
       * the lining were 27cm INSIDE the creature — from the front it had no face
       * at all, just a cream dome. Rather than float a dark ellipsoid in mid-air
       * to clear the bulge, the body grows a muzzle to carry it: it puts the
       * mouth somewhere it can legitimately sit, and it breaks the front
       * silhouette the same way the sail breaks the back one.
       */
      { g: this.sphere(0.42, 14, 11), p: [0, -0.10, -0.70], s: [1.12, 0.66, 0.62], c: pal.body, paint: paintBody },
      // Chest patch, not a chest *plate*. At 0.5 radius and 1.08 wide this was a
      // white dome covering the whole front and it took the specular hit worst.
      { g: this.sphere(0.34, 12, 10), p: [0, -0.30, -0.52], s: [1.3, 0.82, 0.66], c: pal.belly },
      // drips — asymmetric on purpose, and out where the skin actually is
      { g: this.sphere(0.11, 8, 6), p: [0.72, -0.14, 0.2], c: pal.body, paint: paintBody },
      { g: this.sphere(0.08, 8, 6), p: [-0.78, -0.24, 0.12], c: pal.body, paint: paintBody },
      { g: this.sphere(0.06, 8, 6), p: [0.42, -0.44, 0.6], c: pal.body, paint: paintBody },
      { g: this.sphere(0.13, 10, 8), p: [-0.36, -0.34, -0.62], s: [0.8, 1.5, 0.7], c: pal.body },
      /*
       * The tail: three segments curling up and away from the rump, ending in a
       * point that sits 0.55 build-units outside the body's bounding sphere. The
       * old one was a single 0.44 cone half-buried in the flank and it simply did
       * not show — the rear silhouette needs something that leaves the outline,
       * and this is the only appendage that does it from behind.
       */
      // (and it curls sideways as well as up: a tail that curls only in the
      // sagittal plane points its whole length at a camera standing behind the
      // creature and foreshortens to a dark dot, which is precisely what the
      // rear capture showed)
      /*
       * Euler order is XYZ, so a `+z` roll swings a limb hanging along +Y
       * towards -X, not +X. Every segment below is solved from the previous
       * one's endpoint with that in mind — get the sign wrong and the chain
       * comes apart at the joints and shows you its flat cylinder caps, which
       * is exactly what the first attempt at this tail did.
       *   dir1 (0.000, 0.267, 0.962) → end (0.020, -0.115, 1.064)
       *   dir2 (0.751, 0.483, 0.450) → end (0.336,  0.088, 1.253)
       *   dir3 (0.949, 0.309, 0.063) → tip (0.716,  0.212, 1.278)
       */
      { g: this.cyl(0.080, 0.062, 0.34, 7), p: [0.030, -0.160, 0.900], r: [1.30, 0, 0.06], c: dorsal },
      { g: this.cyl(0.062, 0.044, 0.42, 7), p: [0.178, -0.014, 1.159], r: [0.75, 0, -0.85], c: dorsal },
      { g: this.cone(0.062, 0.40, 6), p: [0.526, 0.150, 1.266], r: [0.20, 0, -1.25], c: pal.accent },
      // two vent nubs, because a back needs something to look at
      { g: this.sphere(0.075, 7, 5), p: [-0.33, 0.10, 0.56], s: [1, 0.8, 0.7], c: pal.belly },
      { g: this.sphere(0.055, 7, 5), p: [0.36, 0.01, 0.57], s: [1, 0.8, 0.7], c: pal.belly },
      // Four fangs standing proud of the lip. Teeth inside a dark cavity vanish
      // at ten metres; teeth breaking the outline never do.
      // (re-seated on the snout's real surface — on the old bulge they were at
      // z = -0.75 against a skin at -0.79 and only their tips ever showed)
      { g: this.cone(0.062, 0.22, 5), p: [-0.28, -0.06, -0.90], r: [Math.PI, 0, 0.18], c: '#fffaec' },
      { g: this.cone(0.05, 0.16, 5), p: [-0.08, -0.05, -0.95], r: [Math.PI, 0, -0.08], c: '#fffaec' },
      { g: this.cone(0.055, 0.19, 5), p: [0.14, -0.05, -0.94], r: [Math.PI, 0, 0.1], c: '#fffaec' },
      // one crooked one poking up from the bottom lip
      { g: this.cone(0.05, 0.2, 5), p: [0.30, -0.24, -0.88], r: [0.1, 0, -0.24], c: '#fffaec' },
      // a heavy brow ridge over the stalks, so the front has a scowl to read
      { g: this.sphere(0.17, 10, 8), p: [-0.26, 0.16, -0.5], s: [1.5, 0.6, 0.9], r: [0.3, 0, 0.22], c: pal.accent },
      { g: this.sphere(0.14, 10, 8), p: [0.27, 0.11, -0.52], s: [1.4, 0.6, 0.9], r: [0.3, 0, -0.3], c: pal.accent },
      ];
      /*
       * The sail, in the same buffer — five blades, zero extra draw calls.
       *
       * The first version was authored for the *side* view: 0.42 in X, barely
       * rolled, sitting on the midline. That is a dimetrodon fin, and a
       * dimetrodon fin seen from dead astern is a single hairline. Since Gloop
       * is a thing you chase, dead astern is the view that matters.
       *
       * So the blades now (a) carry real lateral width — 0.62 in X, half again
       * what they had — and (b) splay hard, ±0.4 to ±0.58 radians of roll with
       * the root offset the same way, alternating sides. From behind that is a
       * zigzag of five angled fins with visible faces catching different
       * amounts of key light; from the side it is still one graduated sail,
       * because the roll barely changes the profile.
       */
      for (let i = 0; i < SAIL.length; i++) {
        const [y, z, tilt, h, r, roll] = SAIL[i];
        out.push({
          g: this.cone(r, h, 6), p: [roll * 0.62, y, z], r: [tilt, 0, roll],
          s: [0.62, 1, 1], c: i % 2 ? pal.accent : dorsal,
        });
      }
      // Two flank fins low on the hips. The sail gives the rear silhouette
      // height; nothing gave it WIDTH, so from behind the outline was still a
      // smooth egg with a comb on top. These break the widest part of it.
      // (rolled AWAY from the midline on each side — see the Euler note on the
      // tail; the first pass had both of them aimed back into the belly)
      out.push({ g: this.cone(0.20, 0.52, 6), p: [-0.68, -0.18, 0.62], r: [0.9, 0, 1.15], s: [0.6, 1, 1], c: dorsal });
      out.push({ g: this.cone(0.16, 0.40, 6), p: [0.72, -0.24, 0.56], r: [0.9, 0, -1.25], s: [0.6, 1, 1], c: pal.accent });
      return out;
    }), surf, 0, 0.56, 0, true);
    // A PEAR, not a pancake. Authored at (1.22, 0.86, 1.06) the body came out
    // 1.4m across and 0.86m tall — a beanbag lying on the floor, which is the
    // one silhouette a "fat teardrop with lollipops" must not be.
    body.scale.set(1.02, 1.05, 0.96);
    pivot.add(body);
    parts.body = body;

    /*
     * The grin — ONE continuous mouth, swept along an arc.
     *
     * It used to be three lobes, and at conversational range that is exactly
     * what it read as: three dark olives stuck to the face with gaps of green
     * between them. The lobes were 0.24 apart carrying 0.17-0.215 radii, so
     * adjacent spheres barely touched and every seam showed.
     *
     * Nine lobes on the same arc, each stepped 0.075 apart against a radius
     * that never drops below 0.15, means every sphere is buried more than
     * halfway inside its neighbour and the union has no waist. The corners
     * curve back in Z (to follow the muzzle) and up in Y (so it is a *grin*,
     * not a letterbox), and a slim lip ridge runs under the whole thing so the
     * mouth has a hard lower edge rather than fading into the skin.
     */
    const mouth = this.mesh(this.mergedC('blobMouth', () => {
      const out = [];
      // Seven lobes, not nine, and 9×7 segments rather than 10×8: at 0.10
      // spacing against a radius that never drops below 0.153 each sphere is
      // still more than half inside its neighbours, so the union is smooth and
      // the tessellation nobody can see is not paid for. (The mouth is the one
      // place on this creature where lobe count turned into real triangles —
      // it is instanced on every Gloop on the field.)
      const N = 7;
      for (let i = 0; i < N; i++) {
        const t = (i / (N - 1)) * 2 - 1;              // -1 .. 1 across the face
        out.push({
          g: this.sphere(0.215 - t * t * 0.062, 9, 7),
          // corners swing back around the muzzle and lift into a smile
          p: [t * 0.30, -t * t * 0.055 + Math.abs(t) * 0.028, -0.10 + t * t * 0.085],
          c: '#2a0f22',
        });
      }
      // the lip: a thin pale ridge under the cavity, so the grin has an edge
      for (let i = 0; i < 5; i++) {
        const t = (i / 4) * 2 - 1;
        out.push({
          g: this.sphere(0.085, 7, 5),
          p: [t * 0.30, -0.175 - t * t * 0.02, -0.06 + t * t * 0.085],
          s: [1.5, 0.7, 1.0], c: pal.belly,
        });
      }
      out.push({ g: this.sphere(0.15, 10, 8), p: [0, -0.19, -0.13], s: [1.0, 0.6, 0.9], c: '#ff6f9c' });
      return out;
    }), surf, 0, -0.13, -0.86);
    mouth.scale.set(1.05, 0.5, 0.72);
    body.add(mouth);
    parts.mouth = mouth;

    // Eye stalks. Absurdly long, absurdly different, and each carries a googly
    // eye bigger than the mouth. Everything about the character lives here.
    const mk = (side, len, tilt, r) => {
      const stalk = new THREE.Group();
      stalk.position.set(side * 0.2, 0.34, -0.12);
      stalk.rotation.z = -side * tilt;
      // thin, tapering, with a collar bump under the eye — a plain cylinder
      // reads as a pipe, and the taper is what makes it look boneless
      const tube = this.mesh(this.mergedC(`blobStalk${len}|${v}`, () => [
        { g: this.cyl(0.038, 0.072, len, 7), p: [0, len * 0.5, 0], c: pal.accent },
        { g: this.sphere(0.062, 8, 6), p: [0, len * 0.78, 0], s: [1, 0.7, 1], c: pal.accent },
      ]), surf, 0, 0, 0);
      stalk.add(tube);
      // tilted back a touch so the dark cap sits over the top-rear of the ball
      const e = this.eye(r, pal.body, -0.32);
      e.group.position.y = len + r * 0.55;
      stalk.add(e.group);
      body.add(stalk);
      return { stalk, e };
    };
    // Both stalks are longer than the body is tall. That ratio is the joke: a
    // small wobbling bag carrying two enormous eyes on bendy sticks.
    const L = mk(-1, 1.25, 0.16, 0.25);
    const R = mk(1, 0.72, 0.44, 0.17);   // barely half the length, two thirds the size
    parts.stalkL = L.stalk; parts.stalkR = R.stalk;
    parts.eyeL = L.e; parts.eyeR = R.e;

    // feet: two splayed pads, merged. They paddle in unison, which is funnier
    // than paddling out of phase and costs one draw call instead of two.
    const feet = this.mesh(this.mergedC(`blobFeet|${v}`, () => [
      { g: this.sphere(0.2, 12, 8), p: [-0.34, 0, -0.1], r: [0, 0.22, 0], s: [1.0, 0.46, 1.45], c: pal.accent },
      { g: this.sphere(0.18, 12, 8), p: [0.32, -0.01, -0.06], r: [0, -0.45, 0], s: [0.94, 0.42, 1.35], c: pal.accent },
    ]), surf, 0, 0.1, 0);
    pivot.add(feet);
    parts.feet = feet;
    // kept for compatibility with anything that still reaches for a single foot
    parts.footL = feet; parts.footR = feet;

    parts.tell = this.shell(body, '#c8ff7a', 1.05);
    parts.teleAnchor = mouth;
    return { root, parts, height: 2.3 };
  }

  /**
   * LANKIN — 80% leg. A tiny body on two three-jointed stilts with a drooping
   * neck and a beak longer than its skull; from a distance it is a pair of thin
   * diagonals with a hook on top, which no other monster in the roster resembles.
   *
   * 12 meshes, 2 shadow casters (the shins — they are the silhouette *and* they
   * are what touches the ground, so they are the shadow worth paying for).
   */
  buildStilt(pal, v, rng) {
    const root = new THREE.Group();
    const parts = {};
    const surf = this.vmat('stiltSurf', { roughness: 0.5, metalness: 0.02, rim: 1.4, band: 0.45 });

    // squash pivot at ground level, so the whole gangly thing can compress
    const pivot = new THREE.Group();
    root.add(pivot);
    parts.pivot = pivot;

    const HIP_Y = 2.5;
    const hips = new THREE.Group();
    hips.position.y = HIP_Y;
    pivot.add(hips);
    parts.hips = hips;

    // Backward-bending bird legs. Segment lengths differ per side by ~4% — you
    // never consciously notice, but it kills the mannequin symmetry.
    const leg = (side, thighLen, shinLen) => {
      const hip = new THREE.Group();
      // wide stance: at distance the two legs have to read as two diagonals,
      // and a narrow one collapses them into a single pole
      hip.position.set(side * 0.26, 0, 0);
      hip.rotation.z = -side * 0.1;
      const thigh = this.mesh(this.mergedC(`stiltThigh${thighLen}|${v}`, () => [
        { g: this.cyl(0.062, 0.05, thighLen, 8), p: [0, -thighLen * 0.5, 0], c: pal.belly },
      ]), surf, 0, 0, 0);
      hip.add(thigh);
      const knee = new THREE.Group();
      knee.position.y = -thighLen;
      // knee ball, shin, the whole splayed foot and the darker toe caps are one
      // mesh — three draw calls per leg on a kind that already has six of them
      // is not worth an ankle roll nobody can see
      const shin = this.mesh(this.mergedC(`stiltShin${shinLen}|${v}`, () => [
        { g: this.sphere(0.088, 10, 8), c: pal.belly },
        { g: this.cyl(0.045, 0.038, shinLen, 8), p: [0, -shinLen * 0.5, 0], c: pal.belly },
        { g: this.box(0.1, 0.06, 0.44), p: [0, -shinLen - 0.03, -0.15], c: pal.accent },
        { g: this.box(0.07, 0.05, 0.24), p: [0.1, -shinLen - 0.03, -0.03], r: [0, 0.5, 0], c: pal.accent },
        { g: this.box(0.07, 0.05, 0.24), p: [-0.1, -shinLen - 0.03, -0.03], r: [0, -0.5, 0], c: pal.accent },
        { g: this.box(0.06, 0.05, 0.16), p: [0, -shinLen - 0.03, 0.09], c: pal.accent },
      ]), surf, 0, 0, 0, true);
      knee.add(shin);
      const ankle = new THREE.Group();
      ankle.position.y = -shinLen;
      knee.add(ankle);
      hip.add(knee);
      hips.add(hip);
      return { hip, knee, ankle, foot: shin };
    };
    parts.legL = leg(-1, 1.25, 1.25);
    parts.legR = leg(1, 1.2, 1.3);

    // torso: an egg the size of a melon on top of all that leg, bib merged in
    const torso = new THREE.Group();
    torso.position.y = 0.06;
    hips.add(torso);
    parts.torso = torso;
    _a.set(pal.belly);
    const chest = this.mesh(this.mergedC(`stiltChest|${v}`, () => [
      {
        g: this.lump(0.27, 0.06, 5, 3.1, 14, 12), s: [1.0, 1.34, 1.06], p: [0, 0.14, 0], c: pal.body,
        paint: (x, y, z, c) => c.lerp(_a, clamp01(-z * 2.4 - 0.2) * 0.55),
      },
      { g: this.sphere(0.22, 12, 9), p: [0, 0.1, -0.14], s: [0.92, 1.18, 0.6], c: pal.belly },
    ]), surf, 0, 0, 0);
    torso.add(chest);
    parts.chest = chest;

    // Neck as nested groups so a wave travels up it — a single bone would only
    // ever tilt, and the droop is the whole gag. Two joints carrying two beads
    // each: the wave survives, at half the draw calls of four separate beads.
    const neck = [];
    let prev = torso;
    for (let i = 0; i < 2; i++) {
      const seg = new THREE.Group();
      seg.position.y = i === 0 ? 0.3 : 0.34;
      const r0 = 0.125 - i * 0.022, r1 = r0 - 0.011;
      seg.add(this.mesh(this.mergedC(`stiltNeck${i}|${v}`, () => [
        { g: this.sphere(r0, 10, 8), p: [0, 0.06, 0], c: pal.body },
        { g: this.sphere(r1, 10, 8), p: [0, 0.23, 0], c: pal.body },
      ]), surf, 0, 0, 0));
      prev.add(seg);
      neck.push(seg);
      prev = seg;
    }
    parts.neck = neck;

    const head = new THREE.Group();
    head.position.y = 0.41;
    prev.add(head);
    parts.head = head;
    // skull, the three back-swept hairs and the whole beak, merged. The beak is
    // a different colour, not a different material — that is the point.
    const skull = this.mesh(this.mergedC(`stiltSkull|${v}`, () => [
      { g: this.sphere(0.19, 14, 10), p: [0, 0.02, -0.02], s: [1.0, 0.92, 1.25], c: pal.body },
      { g: this.cyl(0.008, 0.02, 0.34, 5), p: [0, 0.28, 0.06], r: [0.5, 0, 0.15], c: pal.body },
      { g: this.cyl(0.008, 0.018, 0.28, 5), p: [-0.06, 0.26, 0.07], r: [0.7, 0, -0.3], c: pal.body },
      { g: this.cyl(0.008, 0.018, 0.3, 5), p: [0.06, 0.27, 0.07], r: [0.6, 0, 0.45], c: pal.body },
      /*
       * The beak, in four pieces, and the reason it is not one straight cone
       * any more.
       *
       * A cone lying along -Z is magnificent in profile and *invisible head-on*:
       * it points at the camera, foreshortens to a disc the size of a nostril,
       * and the kind whose entire silhouette is "long spike on a thin neck"
       * turns into an egg with two eyes. Capture at 0° showed a yellow smudge
       * between the pupils and nothing else.
       *
       * The fix is that a beak has to leave the head's outline in a direction
       * the camera can see from *anywhere*, which means down. Each segment
       * droops harder than the one before (0.22 → 0.62 → 1.35 radians below
       * horizontal), so head-on the beak reads as a wide wedge hanging out of
       * the face and hooking under it, and the last segment also kicks to one
       * side — the lateral kink — so the outline is never symmetrical.
       *
       * Segment ends were solved forward from the skull surface at z=-0.22, so
       * the pieces actually meet instead of floating apart:
       *   A ends (0, -0.074, -0.552)   B ends (0.070, -0.283, -0.845)
       */
      // A — the wide root. Scaled 1.32 in X: head-on width is the whole point.
      { g: this.cone(0.150, 0.34, 10), p: [0, -0.037, -0.386], r: [-Math.PI / 2 - 0.22, 0, 0], s: [1.32, 1, 1], c: pal.accent },
      // B — the shaft, drooping and drifting off-axis
      { g: this.cone(0.105, 0.36, 9), p: [0.035, -0.179, -0.699], r: [-Math.PI / 2 - 0.62, 0, 0.14], s: [1.15, 1, 1], c: pal.accent },
      // C — the hook. Nearly vertical, and kicked further to the left.
      { g: this.cone(0.062, 0.30, 8), p: [0.090, -0.418, -0.874], r: [-Math.PI / 2 - 1.35, 0, 0.30], c: pal.accent },
      // the pale lower mandible, tucked under the root
      { g: this.cone(0.085, 0.30, 8), p: [0, -0.118, -0.362], r: [-Math.PI / 2 - 0.34, 0, 0], s: [1.15, 1, 1], c: pal.belly },
      // two nostril pits on top of the root — small, but they tell you which
      // end of the wedge is the top when it is pointing straight at you
      { g: this.sphere(0.028, 6, 5), p: [-0.055, 0.028, -0.36], c: '#1c1420' },
      { g: this.sphere(0.028, 6, 5), p: [0.055, 0.024, -0.36], c: '#1c1420' },
    ]), surf, 0, 0, 0);
    head.add(skull);
    parts.tuft = skull;   // the tuft animates with the skull now
    parts.beak = skull;   // and the beak is part of it

    // wildly mismatched eyes: one saucer, one pinprick, two meshes for both
    const pair = this.eyePair([
      { r: 0.175, x: -0.15, y: 0.12, z: -0.11 },
      { r: 0.085, x: 0.15, y: 0.15, z: -0.13 },
    ], pal.body);
    head.add(pair.group);
    parts.eyeL = pair.eyes[0]; parts.eyeR = pair.eyes[1];

    // Noodle arms — no elbow joint worth the name, they just dangle and flail,
    // so the forearm and hand live in the upper arm's buffer and the whole limb
    // swings from the shoulder in two axes.
    const arm = (side, len) => {
      const sh = new THREE.Group();
      sh.position.set(side * 0.26, 0.34, 0);
      sh.rotation.z = -side * 0.25;
      const noodle = this.mesh(this.mergedC(`stiltArm${len}|${v}`, () => [
        { g: this.cyl(0.045, 0.035, len, 7), p: [0, -len * 0.5, 0], c: pal.body },
        // a permanent kink where the elbow used to be, so it reads as a limb
        { g: this.sphere(0.042, 8, 6), p: [0, -len, 0], c: pal.body },
        { g: this.cyl(0.035, 0.028, len * 0.95, 7), p: [0.03, -len - len * 0.45, -0.03], r: [0.14, 0, -0.1], c: pal.body },
        { g: this.cyl(0.016, 0.01, 0.15, 5), p: [0.06, -len * 1.95 - 0.05, -0.1], r: [0.3, 0, 0], c: pal.belly },
        { g: this.cyl(0.016, 0.01, 0.13, 5), p: [0.095, -len * 1.94 - 0.04, -0.06], r: [0, 0, -0.3], c: pal.belly },
        { g: this.cyl(0.016, 0.01, 0.13, 5), p: [0.025, -len * 1.94 - 0.04, -0.06], r: [0, 0, 0.3], c: pal.belly },
      ]), surf, 0, 0, 0);
      sh.add(noodle);
      torso.add(sh);
      // `el` is kept so nothing downstream breaks, but it carries no geometry:
      // all the flail now happens at the shoulder
      const el = new THREE.Group();
      el.position.y = -len;
      sh.add(el);
      return { sh, el, hand: noodle };
    };
    parts.armL = arm(-1, 0.42);
    parts.armR = arm(1, 0.38);

    parts.tell = this.shell(skull, '#ffd05a', 1.14);
    parts.teleAnchor = skull;
    return { root, parts, height: 3.5 };
  }

  /**
   * GNASH — a mouth with legs and two enormous flapping ears.
   *
   * Everything above the jaw is compressed into a brow; everything below is
   * teeth. The ears are twice the width of the skull, which turns a small round
   * enemy into a wide, unmistakable wedge at gameplay distance, and they flap
   * on every step for free secondary motion.
   *
   * 9 meshes, 1 shadow caster. This is the kind you meet most often, so it is
   * the one whose budget matters most.
   */
  buildRunt(pal, v, rng) {
    const root = new THREE.Group();
    const parts = {};
    // Same lesson as the Gloop: at 0.48 roughness with rim 1.48 the skull grew a
    // specular the size of its own brow and the painted dorsal/belly gradient
    // washed out under it. Skin, not vinyl.
    const surf = this.vmat('runtSurf', { roughness: 0.64, metalness: 0, rim: 1.1, band: 0.48 });

    const pivot = new THREE.Group();
    root.add(pivot);
    parts.pivot = pivot;

    const head = new THREE.Group();
    head.position.y = 0.5;
    pivot.add(head);
    parts.head = head;

    /*
     * The paint job, rewritten for the view you actually spend the fight
     * looking at.
     *
     * Gnash is the kind you meet most often and the kind you chase, so the
     * back of it is on screen more than the face is — and the back was one
     * unbroken orange dome with two ear tips and a tail, the weakest rear read
     * in the roster. The old paint lerped 50% toward accent across a band that
     * covered the crown, which on an ellipsoid this shallow is a soft gradient
     * with no edge anywhere.
     *
     * Now: a hard, near-black dorsal saddle running crown to rump (accent on
     * all three palettes is nearly black, so this is a two-value read, not a
     * tint), broken by three transverse tiger bands that only exist on the
     * back, over a pale jaw and throat. Boar, not balloon.
     */
    _a.set(pal.belly); _b.set(pal.accent);
    const paintSkull = (x, y, z, c) => {
      const dorsal = clamp01((y * 1.5 + z * 1.7 - 0.22) * 2.2);
      c.lerp(_b, dorsal * 0.86);
      // transverse bands, fading out before they reach the face
      const band = Math.sin(z * 9.5 + y * 4.5 + x * 0.6);
      c.multiplyScalar(1 - clamp01(band * 2.2 - 0.9) * 0.45 * clamp01(dorsal * 2));
      c.lerp(_a, clamp01(-y * 2.6 - 0.15) * 0.45);
    };

    // Wide, flat, wedge-shaped skull with the mouth cavity and the whole upper
    // set of teeth merged in — nothing about it is spherical, and it is one draw.
    const skull = this.mesh(this.mergedC(`runtHead|${v}`, () => {
      const out = [
        { g: this.lump(0.42, 0.06, 6, 5.5, 14, 11), p: [0, 0.02, 0], s: [1.32, 0.82, 0.94], c: pal.body, paint: paintSkull },
        // the mouth cavity, always visible between the jaws
        { g: this.sphere(0.34, 12, 9), p: [0, -0.07, -0.14], s: [1.05, 0.72, 0.9], c: '#3d0d18' },
      ];
      // uneven spacing and lengths — a perfect row of teeth looks manufactured
      const xs = [-0.32, -0.18, -0.04, 0.11, 0.25, 0.36];
      const hs = [0.17, 0.23, 0.13, 0.2, 0.26, 0.14];
      for (let i = 0; i < xs.length; i++) {
        out.push({ g: this.cone(0.055, hs[i], 5), p: [xs[i], -0.07, -0.26], r: [Math.PI + 0.15, 0, (i % 2 ? 0.12 : -0.1)], c: '#fff6e2' });
      }
      /*
       * The crest: five back-swept quills down the spine, staggered off the
       * midline so from dead astern they are a zigzag rather than one edge-on
       * line. Every one is seated on the skull's real surface (ellipsoid
       * 0.55 × 0.34 × 0.395) with its centre AT the skin, so half its length is
       * outside — the only half that does anything for an outline.
       *
       * This is the same medicine the Gloop's sail got, and Gnash needed it
       * more: the Gloop is something you circle, Gnash is something that runs
       * away from you.
       */
      const CREST = [
        // [x, y, z, radius, height, sweep, roll]
        [-0.07, 0.37, 0.00, 0.105, 0.44, 0.34, 0.20],
        [0.13, 0.35, 0.13, 0.092, 0.40, 0.50, -0.34],
        [-0.18, 0.31, 0.24, 0.080, 0.34, 0.66, 0.40],
        [0.09, 0.26, 0.32, 0.066, 0.27, 0.82, -0.28],
      ];
      for (let i = 0; i < CREST.length; i++) {
        const [x, y, z, r, h, sweep, roll] = CREST[i];
        out.push({
          // Sweep angles matter more than length. At 0.8-1.4 rad these lay
          // almost flat along the skull and read as twigs stuck to a balloon;
          // at 0.34-0.82 they stand up off the back and the outline gets them.
          // Rolled hard alternating left/right so the row is a zigzag, not one
          // edge-on line — the same lesson as the Gloop's sail. Blunt and
          // six-sided rather than long and flat: this is a scruffy ruff on a
          // small angry animal, not a set of railings.
          g: this.cone(r, h, 6), p: [x, y, z], r: [sweep, 0, roll],
          s: [0.85, 1, 1], c: i % 2 ? pal.accent : '#241618',
        });
      }
      // two blunt shoulder lumps where the neck would be if it had one — they
      // give the rear silhouette a waist, so the body stops being one egg
      out.push({ g: this.sphere(0.17, 9, 7), p: [-0.34, 0.02, 0.26], s: [1, 0.85, 1.1], c: pal.body, paint: paintSkull });
      out.push({ g: this.sphere(0.14, 9, 7), p: [0.36, -0.01, 0.24], s: [1, 0.85, 1.1], c: pal.body, paint: paintSkull });
      return out;
    }), surf, 0, 0.02, 0, true);
    head.add(skull);

    // Ears. Twice the width of the skull, hinged so they can flap and pin back.
    const earGeo = this.mergedC(`runtEar|${v}`, () => [
      { g: this.cone(0.2, 0.62, 6), p: [0, 0.24, 0], s: [1, 1, 0.4], c: pal.body },
      { g: this.sphere(0.09, 8, 6), p: [0, 0.5, 0], s: [1, 1.3, 0.5], c: pal.accent },
      // a darker inner leaf so the ear reads as an ear from the front, not as a fin
      { g: this.cone(0.13, 0.44, 6), p: [0, 0.22, -0.035], s: [1, 1, 0.3], c: pal.accent },
      // …and a dark spine up the BACK of the ear, which is the face of it you
      // see while chasing the thing. Without it the pair are two plain orange
      // paddles from behind, indistinguishable from the body they sit on.
      { g: this.cone(0.075, 0.54, 5), p: [0, 0.23, 0.062], s: [0.9, 1, 0.5], c: '#1a1114' },
    ]);
    const mkEar = (side, scale, tilt) => {
      const pivotE = new THREE.Group();
      pivotE.position.set(side * 0.42, 0.16, 0.06);
      pivotE.rotation.z = -side * tilt;
      const m = this.mesh(earGeo, surf, 0, 0, 0);
      m.scale.setScalar(scale);
      pivotE.add(m);
      head.add(pivotE);
      return pivotE;
    };
    // Rest angle. Two passes on this. At 60-72° out from vertical the pair were
    // a manta ray's wings; at 42° they were still a wide horizontal V, because a
    // V is a V at any angle — what was missing is that a real ear is *raked
    // back*, not just less splayed. So: 26°/33° out (asymmetric, as always) and
    // a positive X rest that cocks both up and back over the skull. The rest
    // pose now reads "alert animal" and the charge pose — ears streaming flat
    // behind — has somewhere to travel from.
    parts.earL = mkEar(-1, 1.0, 0.46);
    parts.earR = mkEar(1, 0.82, 0.58);   // smaller and pinned back harder

    // lower jaw drops open for the bite; tusks stick UP past the top lip
    const jaw = new THREE.Group();
    jaw.position.set(0, -0.16, 0.06);
    head.add(jaw);
    parts.jaw = jaw;
    const chin = this.mesh(this.mergedC(`runtJaw|${v}`, () => {
      const out = [{ g: this.sphere(0.36, 12, 9), p: [0, -0.07, -0.18], s: [1.1, 0.44, 0.95], c: pal.belly }];
      const xs = [-0.24, -0.1, 0.05, 0.19, 0.3];
      const hs = [0.15, 0.2, 0.13, 0.17, 0.11];
      for (let i = 0; i < xs.length; i++) {
        out.push({ g: this.cone(0.05, hs[i], 5), p: [xs[i], 0.03, -0.3], r: [-0.12, 0, (i % 2 ? -0.14 : 0.1)], c: '#fff6e2' });
      }
      // the two tusks — long enough to break the head's outline from outside
      out.push({ g: this.cone(0.062, 0.42, 6), p: [-0.34, 0.12, -0.26], r: [-0.3, 0, 0.22], c: '#fff6e2' });
      out.push({ g: this.cone(0.052, 0.32, 6), p: [0.36, 0.1, -0.25], r: [-0.26, 0, -0.3], c: '#fff6e2' });
      return out;
    }), surf, 0, 0, 0);
    jaw.add(chin);

    // two furious pinprick eyes; no lids — the brow does all the acting
    const pair = this.eyePair([
      { r: 0.12, x: -0.17, y: 0.24, z: -0.3 },
      { r: 0.1, x: 0.175, y: 0.22, z: -0.31 },
    ], pal.body);
    head.add(pair.group);
    parts.eyeL = pair.eyes[0]; parts.eyeR = pair.eyes[1];

    // One continuous slab of brow with a preposterous horn welded onto it, so
    // the horn scowls too. Merged: one draw call for the entire expression.
    const brow = new THREE.Group();
    brow.position.set(0, 0.32, -0.22);
    const browBar = this.mesh(this.mergedC(`runtBrow|${v}`, () => [
      { g: this.box(0.66, 0.12, 0.16), p: [0, 0, 0], r: [0, 0, 0.06], c: pal.accent },
      { g: this.cone(0.075, 0.52, 6), p: [-0.2, 0.2, 0.14], r: [0.34, 0, 0.5], c: pal.accent },
      { g: this.cone(0.045, 0.22, 6), p: [0.26, 0.11, 0.1], r: [0.4, 0, -0.7], c: pal.accent },
    ]), surf, 0, 0, 0);
    brow.add(browBar);
    brow.rotation.x = -0.35;
    head.add(brow);
    parts.brow = brow;

    // stubby legs in oversized boots, straight out of a cartoon
    const legMk = (side, len) => {
      const hip = new THREE.Group();
      hip.position.set(side * 0.18, 0.26, 0);
      const m = this.mesh(this.mergedC(`runtLeg${len}|${v}`, () => [
        { g: this.cyl(0.06, 0.055, len, 6), p: [0, -len * 0.5, 0], c: pal.accent },
        { g: this.box(0.19, 0.13, 0.34), p: [0, -len - 0.04, -0.06], c: pal.accent },
        { g: this.sphere(0.1, 8, 6), p: [0, -len - 0.03, -0.22], s: [1, 0.8, 1.1], c: pal.belly },
      ]), surf, 0, 0, 0);
      hip.add(m);
      pivot.add(hip);
      return { hip, boot: m };
    };
    parts.legL = legMk(-1, 0.22);
    parts.legR = legMk(1, 0.19);

    /*
     * A long whippy tail with a spade on the end. It used to run straight out
     * along +Z, which means it pointed directly at anybody standing behind the
     * creature and foreshortened into a dot — the same failure as the stilt's
     * beak, on the kind that spends most of its life running away from you.
     * It now rises and curls to one side, so the spade is held up against the
     * sky where the rear view can find it.
     */
    const tail = new THREE.Group();
    tail.position.set(0, 0.42, 0.34);
    tail.add(this.mesh(this.mergedC(`runtTail|${v}`, () => [
      // solved endpoint-to-endpoint (Euler XYZ: a +z roll swings towards -X):
      //   dir1 (0.000, 0.218, 0.976) → end (0.000, 0.069, 0.346)
      //   dir2 (0.389, 0.749, 0.536) → end (0.132, 0.324, 0.528)
      { g: this.cyl(0.065, 0.045, 0.36, 6), p: [0.000, 0.030, 0.170], r: [Math.PI / 2 - 0.22, 0, 0], c: pal.body, paint: paintSkull },
      { g: this.cyl(0.048, 0.034, 0.34, 6), p: [0.066, 0.197, 0.437], r: [Math.PI / 2 - 0.95, 0, -0.40], c: pal.accent },
      { g: this.cone(0.135, 0.34, 6), p: [0.248, 0.445, 0.559], r: [0.25, 0, -0.75], s: [1, 1, 0.55], c: pal.accent },
    ]), surf, 0, 0, 0));
    pivot.add(tail);
    parts.tail = tail;

    parts.tell = this.shell(skull, '#ff7a3c', 1.16);
    parts.teleAnchor = head;
    return { root, parts, height: 1.15 };
  }

  /**
   * SIR CLANGWORTH — pauldrons the size of dustbins, a head like a walnut, one
   * gigantic hammer arm and one dainty little arm. The silhouette is a wide
   * armoured trapezoid; nothing else in the roster is that broad.
   *
   * Two surface classes, not seven materials: plate (metallic, banded hard) and
   * cloth (matte, double-sided). Steel, trim, gold and the dark helm are all
   * colours in the plate buffer.
   *
   * 14 meshes, 2 shadow casters.
   */
  buildBaron(pal, v, rng) {
    const root = new THREE.Group();
    const parts = {};
    // Metalness stays moderate on purpose. At 0.7 the whole knight turns into
    // one chrome smear under an outdoor sky and the pauldrons stop reading as
    // separate masses; the silhouette is worth more than the specular.
    const plate = this.vmat('baronPlate', { roughness: 0.37, metalness: 0.45, rim: 1.7, band: 0.6 });
    const cloth = this.vmat('baronCloth', {
      roughness: 0.88, metalness: 0, rim: 1.35, band: 0.42, side: THREE.DoubleSide,
    });
    const plume = pal.plume ?? '#e0483c';

    const pivot = new THREE.Group();
    root.add(pivot);
    parts.pivot = pivot;

    // short thick legs, one boot planted wider than the other
    const legMk = (side, len, splay) => {
      const hip = new THREE.Group();
      hip.position.set(side * 0.3, 0.62, 0);
      hip.rotation.z = -side * splay;
      const m = this.mesh(this.mergedC(`baronLeg${len}|${v}`, () => [
        { g: this.cyl(0.16, 0.13, len, 8), p: [0, -len * 0.5, 0], c: pal.belly },
        { g: this.box(0.3, 0.16, 0.46), p: [0, -len - 0.06, -0.06], c: pal.belly },
        { g: this.box(0.26, 0.1, 0.12), p: [0, -len + 0.04, -0.2], c: pal.accent },
      ]), plate, 0, 0, 0);
      hip.add(m);
      pivot.add(hip);
      return { hip, boot: m };
    };
    parts.legL = legMk(-1, 0.5, 0.1);
    parts.legR = legMk(1, 0.46, 0.16);

    const torso = new THREE.Group();
    torso.position.y = 0.66;
    pivot.add(torso);
    parts.torso = torso;

    // breastplate + gold belt + skirt: three colours, one buffer, one draw
    const belly = this.mesh(this.mergedC(`baronTorso|${v}`, () => [
      { g: this.sphere(0.6, 16, 12), p: [0, 0.4, -0.02], s: [1.0, 0.94, 0.88], c: pal.belly },
      { g: this.torus(0.55, 0.075, 14), p: [0, 0.06, 0], r: [Math.PI / 2, 0, 0], s: [1.02, 1.0, 0.85], c: pal.accent },
      { g: this.cyl(0.58, 0.46, 0.34, 12), p: [0, -0.1, 0], c: pal.belly },
      // a gold chevron on the breastplate, so the front reads as heraldry
      { g: this.box(0.34, 0.07, 0.1), p: [0, 0.52, -0.52], r: [0.2, 0, 0.42], c: pal.accent },
      { g: this.box(0.34, 0.07, 0.1), p: [0, 0.52, -0.52], r: [0.2, 0, -0.42], c: pal.accent },
    ]), plate, 0, 0, 0, true);
    torso.add(belly);

    // pauldrons: absurd, and the left one is noticeably bigger
    const pauldron = (side, r, spikes) => {
      const g = new THREE.Group();
      g.position.set(side * 0.62, 0.72, 0);
      g.rotation.z = -side * 0.22;
      const dome = this.mesh(this.mergedC(`baronPauldron${r}|${spikes}|${v}`, () => {
        const out = [{ g: this.sphere(r, 14, 10), s: [1.2, 0.82, 1.08], c: pal.body }];
        for (let i = 0; i < spikes; i++) {
          const a = -0.5 + (i / Math.max(1, spikes - 1)) * 1.0;
          out.push({
            g: this.cone(0.075, 0.36, 6), p: [Math.sin(a) * 0.3, 0.18, Math.cos(a) * -0.28],
            r: [-0.5, 0, a * 0.5], c: pal.accent,
          });
        }
        return out;
      }), plate, 0, 0, 0);
      g.add(dome);
      torso.add(g);
      return g;
    };
    parts.pauldronL = pauldron(-1, 0.46, 4);
    parts.pauldronR = pauldron(1, 0.38, 3);

    // walnut head with a visor slit and a preposterous plume
    const head = new THREE.Group();
    head.position.set(0, 0.92, -0.04);
    torso.add(head);
    parts.head = head;
    // The helm is deliberately the DARK colour. Two dustbin pauldrons in bright
    // steel with a bright head between them is one continuous light mass; a dark
    // walnut head with a glowing slit is a face.
    const helm = this.mesh(this.mergedC(`baronHelm|${v}`, () => [
      { g: this.sphere(0.23, 14, 11), s: [1.0, 1.1, 1.05], c: pal.belly },
      { g: this.box(0.36, 0.09, 0.07), p: [0, 0.01, -0.21], c: pal.belly },
      { g: this.cyl(0.2, 0.26, 0.12, 12), p: [0, -0.22, 0], c: pal.belly },   // gorget
      { g: this.box(0.32, 0.05, 0.05), p: [0, 0.01, -0.235], c: '#0e0b14' },  // the slit
    ]), plate, 0, 0, 0);
    head.add(helm);
    // "eyes" are two glowing pips inside the slit; they slide to track you,
    // which is somehow more unsettling than actual eyeballs.
    const pipMat = this.glowMat(pal.accent, 0.95);
    const pips = this.mesh(this.merged('baronPips', () => [
      { g: this.sphere(0.05, 8, 6), p: [-0.08, 0, 0], s: [1.3, 1, 1] },
      { g: this.sphere(0.042, 8, 6), p: [0.085, 0, 0], s: [1.3, 1, 1] },
    ]), pipMat, 0, 0.01, -0.245);
    head.add(pips);
    this.detail(parts, pips);
    parts.pips = { mesh: pips, mat: pipMat, base: 0 };

    const crest = new THREE.Group();
    crest.position.y = 0.2;
    head.add(crest);
    // a plume you could see from orbit
    const plumeMesh = this.mesh(this.mergedC(`baronPlume|${v}`, () => [
      { g: this.cone(0.12, 0.72, 7), p: [0, 0.34, 0.04], r: [0.16, 0, 0.05], c: plume },
      { g: this.cone(0.095, 0.5, 7), p: [0, 0.22, 0.2], r: [0.5, 0, 0], c: plume },
      { g: this.cone(0.075, 0.34, 7), p: [0, 0.12, 0.34], r: [0.95, 0, 0], c: plume },
      { g: this.cone(0.06, 0.24, 7), p: [0.07, 0.06, 0.44], r: [1.25, 0, 0.2], c: plume },
    ]), cloth, 0, 0, 0);
    crest.add(plumeMesh);
    parts.crest = crest;

    // the hammer arm — three times the mass of the other one
    const armR = new THREE.Group();
    armR.position.set(0.66, 0.7, 0);
    torso.add(armR);
    const upperR = this.mesh(this.mergedC(`baronUpperR|${v}`, () => [
      { g: this.cyl(0.13, 0.12, 0.46, 8), p: [0, -0.23, 0], c: pal.belly },
    ]), plate, 0, 0, 0);
    armR.add(upperR);
    const elbowR = new THREE.Group();
    elbowR.position.y = -0.46;
    elbowR.add(this.mesh(this.mergedC(`baronForeR|${v}`, () => [
      { g: this.sphere(0.15, 10, 8), c: pal.body },
      { g: this.cyl(0.12, 0.14, 0.44, 8), p: [0, -0.22, 0], c: pal.body },
    ]), plate, 0, 0, 0));
    armR.add(elbowR);
    const hammer = new THREE.Group();
    hammer.position.y = -0.5;
    elbowR.add(hammer);
    const headBlock = new THREE.Group();
    headBlock.position.y = -0.62;
    hammer.add(headBlock);
    // haft and head are one mesh, hung off the head group: when the hammer
    // buries itself the shaft goes down with it, which is what burying means
    const block = this.mesh(this.mergedC(`baronHammer|${v}`, () => [
      { g: this.cyl(0.06, 0.06, 0.9, 7), p: [0, 0.42, 0], c: '#6b4a2c' },
      { g: this.box(0.44, 0.42, 0.7), c: pal.body },
      { g: this.box(0.48, 0.13, 0.13), p: [0, 0, -0.31], c: pal.accent },
      { g: this.box(0.48, 0.13, 0.13), p: [0, 0, 0.31], c: pal.accent },
      { g: this.cone(0.12, 0.24, 6), p: [0, 0, -0.46], r: [-Math.PI / 2, 0, 0], c: pal.accent },
    ]), plate, 0, 0, 0, true);
    headBlock.add(block);
    parts.armR = { root: armR, elbow: elbowR, hammer, head: headBlock, block };

    // and the little one, one mesh from shoulder to fist
    const armL = new THREE.Group();
    armL.position.set(-0.68, 0.66, 0);
    torso.add(armL);
    armL.add(this.mesh(this.mergedC(`baronArmL|${v}`, () => [
      { g: this.cyl(0.055, 0.045, 0.36, 6), p: [0, -0.18, 0], c: pal.belly },
      { g: this.cyl(0.045, 0.04, 0.3, 6), p: [0.02, -0.5, -0.02], r: [0.1, 0, -0.08], c: pal.belly },
      { g: this.sphere(0.08, 8, 6), p: [0.04, -0.68, -0.04], c: pal.body },
    ]), plate, 0, 0, 0));
    const elbowL = new THREE.Group();
    elbowL.position.y = -0.36;
    armL.add(elbowL);
    parts.armL = { root: armL, elbow: elbowL };

    // cape in two segments so it can whip on the slam
    const cape0 = new THREE.Group();
    cape0.position.set(0, 0.95, 0.22);
    cape0.add(this.mesh(this.mergedC(`baronCape0|${v}`, () => [
      { g: this.cyl(0.5, 0.62, 0.6, 10, 1), p: [0, -0.3, 0.02], c: plume },
    ]), cloth, 0, 0, 0));
    const cape1 = new THREE.Group();
    cape1.position.y = -0.6;
    cape1.add(this.mesh(this.mergedC(`baronCape1|${v}`, () => [
      { g: this.cyl(0.62, 0.5, 0.66, 10, 1), p: [0, -0.33, 0.04], c: plume },
    ]), cloth, 0, 0, 0));
    cape0.add(cape1);
    torso.add(cape0);
    parts.cape0 = cape0; parts.cape1 = cape1;

    parts.tell = this.shell(block, '#ffb03c', 1.2);
    parts.teleAnchor = block;
    return { root, parts, height: 2.4 };
  }

  /**
   * THREE LADS IN A CLOAK — a stack of three small monsters pretending, badly,
   * to be one tall one. The segments are nested so a lean at the bottom
   * cascades up the tower, which is what makes it read as precarious.
   *
   * Reads as a narrow triangle with a ludicrous hat, against the stilt's two
   * thin diagonals — the two tall kinds must not share a silhouette.
   *
   * 12 meshes, 2 shadow casters.
   */
  buildTotem(pal, v, rng) {
    const root = new THREE.Group();
    const parts = {};
    const surf = this.vmat('totemSurf', { roughness: 0.5, metalness: 0.02, rim: 1.4, band: 0.45 });
    const cloth = this.vmat('totemCloth', {
      roughness: 0.85, metalness: 0, rim: 1.3, band: 0.5, side: THREE.DoubleSide,
    });
    const hatC = '#20263a';

    _a.set(pal.belly);
    const paintLad = (x, y, z, c) => c.lerp(_a, clamp01(-z * 2.2 - 0.3) * 0.5);

    const seg0 = new THREE.Group();
    root.add(seg0);
    parts.seg0 = seg0;
    const b0 = this.mesh(this.mergedC(`totemB0|${v}`, () => [
      { g: this.lump(0.42, 0.06, 5, 2.2, 14, 11), p: [0, 0.44, 0], s: [1.05, 0.95, 1.0], c: pal.body, paint: paintLad },
    ]), surf, 0, 0, 0);
    seg0.add(b0);
    parts.body0 = b0;
    /*
     * THE BOOTS. Two enormous boots poking out from under a cloak is the entire
     * gag of this kind, and it has never once been visible in a capture.
     *
     * Three separate things were hiding them and all three are fixed here and
     * in `Brains.animate`:
     *
     *  1. They were small — a 0.48-long boot under a cloak whose hem is 0.68
     *     across is inside the hem's own footprint from every angle above the
     *     ankle, which is every angle the game camera is ever at.
     *  2. They were parked at z = -0.3 by the factory and then dragged straight
     *     back to z ≈ -0.02 by the walk cycle, which authored its own base
     *     offset. The factory's placement never survived the first frame.
     *  3. The cloak hem hung to y = 0.24, below the top of the boot.
     *
     * So: 0.86 long, 0.30 wide, toes splayed out, planted well forward, with a
     * turned-up toe cap and a pale sole rim that catches the key light. The toe
     * now reaches z ≈ -0.95, a clear 0.2 beyond the widest part of the cloak.
     */
    const footGeo = this.mergedC('totemfoot', () => [
      { g: this.box(0.30, 0.20, 0.62), p: [0, 0, -0.20], c: hatC },
      // the turned-up toe: a cartoon boot never ends in a flat face
      { g: this.sphere(0.17, 10, 8), p: [0, 0.02, -0.52], s: [0.92, 1.0, 1.15], c: hatC },
      { g: this.sphere(0.10, 8, 6), p: [0, 0.13, -0.55], s: [0.8, 0.8, 0.7], c: hatC },
      // ankle cuff, so the boot has a top and does not read as a floating brick
      { g: this.cyl(0.16, 0.19, 0.14, 10), p: [0, 0.13, -0.02], c: pal.accent },
      { g: this.box(0.33, 0.06, 0.66), p: [0, -0.11, -0.20], c: '#0e1220' },   // a comedy sole
      { g: this.box(0.30, 0.035, 0.14), p: [0, -0.115, -0.50], c: pal.belly },  // pale toe rim
      { g: this.box(0.24, 0.07, 0.12), p: [0, -0.10, 0.10], c: '#0e1220' },     // heel
    ]);
    const footMk = (side, z) => {
      const f = this.mesh(footGeo, surf, side * 0.30, 0.115, z);
      f.rotation.y = side * 0.26;   // toes out. Nobody stands with their feet parallel.
      seg0.add(f);
      return f;
    };
    parts.footL = footMk(-1, -0.40);
    parts.footR = footMk(1, -0.34);

    const seg1 = new THREE.Group();
    seg1.position.y = 0.82;
    seg0.add(seg1);
    parts.seg1 = seg1;
    const b1 = this.mesh(this.mergedC(`totemB1|${v}`, () => [
      { g: this.lump(0.36, 0.06, 5.5, 4.4, 14, 11), p: [0, 0.36, 0], c: pal.body, paint: paintLad },
    ]), surf, 0, 0, 0);
    seg1.add(b1);
    parts.body1 = b1;

    // Fake "monster arms": empty sleeves hanging off the middle lad with big
    // mittens on the ends. Nobody is in them. They flap — from the shoulder,
    // since a sleeve has no elbow to bend at anyway.
    const arm = (side) => {
      const sh = new THREE.Group();
      // Out at the cloak's own shoulder line, not tucked against the lad's
      // body. With the cloak only knee-high the sleeves used to hang inside its
      // cone and never appear in a single frame; splayed from here they swing
      // clear of a robe that is 0.52 across at this height, and the pair of
      // flapping empty mittens finally makes it into the silhouette.
      // NOTE THE SIGN. `-side` swings a limb that hangs down -Y towards +X for
      // the left shoulder — i.e. inwards, across the body — which is why these
      // sleeves have never appeared in a single capture: both of them were
      // tucked inside the cloak's cone. `+side` throws them outwards.
      sh.position.set(side * 0.44, 0.52, -0.02);
      sh.rotation.z = side * 0.62;
      const sleeve = this.mesh(this.mergedC(`totemSleeve|${v}`, () => [
        { g: this.cyl(0.11, 0.13, 0.44, 8), p: [0, -0.22, 0], c: pal.accent },
        { g: this.cyl(0.12, 0.16, 0.42, 8), p: [0.02, -0.64, -0.02], r: [0.12, 0, -0.06], c: pal.accent },
        { g: this.sphere(0.19, 12, 9), p: [0.05, -0.9, -0.05], s: [1.0, 0.9, 1.15], c: pal.accent },
      ]), cloth, 0, 0, 0);
      sh.add(sleeve);
      const el = new THREE.Group();
      el.position.y = -0.44;
      sh.add(el);
      seg1.add(sh);
      return { sh, el, hand: sleeve };
    };
    parts.armL = arm(-1);
    parts.armR = arm(1);

    const seg2 = new THREE.Group();
    seg2.position.y = 0.74;
    seg1.add(seg2);
    parts.seg2 = seg2;
    const b2 = this.mesh(this.mergedC(`totemB2|${v}`, () => [
      { g: this.lump(0.3, 0.06, 6, 6.6, 14, 11), p: [0, 0.28, 0], c: pal.body, paint: paintLad },
    ]), surf, 0, 0, 0);
    seg2.add(b2);
    parts.body2 = b2;

    const head = new THREE.Group();
    head.position.y = 0.4;
    seg2.add(head);
    parts.head = head;
    const pair = this.eyePair([
      { r: 0.17, x: -0.15, y: 0.05, z: -0.22 },
      { r: 0.13, x: 0.15, y: 0.02, z: -0.24 },
    ], pal.body);
    head.add(pair.group);
    parts.eyeL = pair.eyes[0]; parts.eyeR = pair.eyes[1];
    const mouth = this.mesh(this.mergedC('totemMouth', () => [
      { g: this.sphere(0.1, 10, 8), s: [1.3, 0.6, 0.5], c: hatC },
    ]), surf, 0, -0.16, -0.25);
    head.add(mouth);
    parts.mouth = this.detail(parts, mouth);

    // A comically tall hat. It is the whole "we are definitely one big monster"
    // plan, and it doubles the silhouette height for one draw call.
    const hat = new THREE.Group();
    hat.position.y = 0.18;
    head.add(hat);
    const hatBody = this.mesh(this.mergedC(`totemHat|${v}`, () => [
      { g: this.torus(0.27, 0.05, 14), r: [Math.PI / 2, 0, 0], s: [1, 1, 0.6], c: hatC },
      { g: this.cone(0.24, 0.86, 10), p: [0.03, 0.42, 0], r: [0, 0, 0.13], c: hatC },
      { g: this.torus(0.21, 0.04, 12), p: [0, 0.08, 0], r: [Math.PI / 2, 0, 0], c: pal.accent },
    ]), surf, 0, 0, 0, true);
    hat.add(hatBody);
    parts.hat = hat;

    /*
     * THE CLOAK.
     *
     * It was a knee-length skirt on the bottom lad, and the consequence was
     * that the two lads above it stood there in the open: from the front this
     * kind read as a bald peach-coloured snowman standing in a purple bucket
     * wearing a party hat. There is no disguise in that, and "three monsters
     * pretending to be one" is the whole joke — if the disguise is not covering
     * anything, the joke has no setup and the boots have nothing to give away.
     *
     * The cloak now runs from a collar at the top lad's chin (y = 1.62) down to
     * an ankle-height hem (y = 0.32), so what you see is: one hat, one head,
     * one enormous conical robe, and two boots. Exactly the shape a child draws
     * when they mean "several people in a coat".
     *
     * Radii are solved against the lean the brain actually applies. The middle
     * lad is a 0.36 sphere centred at y = 1.18 and `seg1.rotation.x` reaches
     * 0.4 rad, putting his flank at 0.50 from the axis; the cloak is 0.577
     * across at that height, so he stays hidden through the whole sway. The top
     * lad DOES break out of the collar at full telegraph lean, and that is
     * welcome — a lad leaning out of the disguise to look at you is the gag
     * paying off, not a bug.
     */
    const cloak = new THREE.Group();
    cloak.position.y = 0.8;
    seg0.add(cloak);
    const skirt = this.mesh(this.mergedC(`totemCloak|${v}`, () => [
      {
        g: this.geo('totemcloakTube', () =>
          new THREE.CylinderGeometry(0.44, 0.78, 1.30, 18, 1, true)), p: [0, 0.17, 0], c: pal.accent,
      },
      // collar, rolled over at the top so the cone has a lip instead of an edge
      { g: this.torus(0.46, 0.07, 14), p: [0, 0.81, 0], r: [Math.PI / 2, 0, 0], s: [1, 1, 0.8], c: pal.accent },
      /*
       * THE PEEP SLIT. The one thing the silhouette cannot say on its own is
       * that there is more than one of them under there. A dark letterbox at
       * the middle lad's eye height with two pale pips inside it says it in a
       * single glance and costs nothing — it lives in the cloak's own buffer.
       */
      { g: this.box(0.34, 0.075, 0.05), p: [0, 0.35, -0.545], r: [-0.18, 0, 0.04], c: '#100d18' },
      { g: this.sphere(0.032, 8, 6), p: [-0.075, 0.352, -0.565], c: '#f6f2e6' },
      { g: this.sphere(0.028, 8, 6), p: [0.072, 0.348, -0.565], c: '#f6f2e6' },
      { g: this.sphere(0.017, 6, 5), p: [-0.078, 0.350, -0.585], c: '#14101a' },
      { g: this.sphere(0.015, 6, 5), p: [0.070, 0.346, -0.585], c: '#14101a' },
      /*
       * ELBOWS. From dead behind the cloak was a smooth blue traffic cone —
       * technically a disguise, but a disguise with nothing going on under it.
       * Two lumps pushing the fabric out at chest and hip height, on opposite
       * sides and at odd heights, say "there are limbs in here" in one glance,
       * and they break the cone's dead-smooth profile at exactly the angle that
       * had nothing else to look at.
       */
      { g: this.sphere(0.21, 10, 8), p: [0.40, 0.24, 0.34], s: [0.85, 1.1, 0.8], c: pal.accent },
      { g: this.sphere(0.17, 10, 8), p: [-0.46, -0.16, 0.42], s: [0.85, 1.0, 0.8], c: pal.accent },
      // a knee shoving out the front-left, for the same reason
      { g: this.sphere(0.16, 10, 8), p: [-0.44, -0.26, -0.38], s: [0.9, 1.0, 0.85], c: pal.accent },
      // vertical folds. Cloth without folds is sheet metal, and a smooth cone
      // under this lighting rig is one continuous specular sweep with no edge
      // anywhere on it.
      // (seated at radius 0.57 against a surface that is 0.61 across at this
      // height, and raked out 0.26 rad so each rib lies along the cone's slope
      // instead of cutting through it)
      ...[0.35, 1.30, 2.45, 3.45, 4.55, 5.55].map((a, i) => ({
        g: this.cone(0.085, 1.12, 4),
        p: [Math.sin(a) * 0.57, 0.17, Math.cos(a) * 0.57],
        r: [-Math.cos(a) * 0.26, a, Math.sin(a) * 0.26],
        s: [0.5 + (i % 2) * 0.2, 1, 1], c: pal.accent,
      })),
      // a ragged hem: tatters hanging past the cut, so the edge is not a
      // machined circle
      { g: this.cone(0.15, 0.34, 5), p: [-0.60, -0.55, 0.34], r: [Math.PI, 0, 0.16], c: pal.accent },
      { g: this.cone(0.12, 0.24, 5), p: [0.56, -0.53, -0.40], r: [Math.PI, 0, -0.2], c: pal.accent },
      { g: this.cone(0.14, 0.30, 5), p: [0.24, -0.54, 0.66], r: [Math.PI, 0, 0.1], c: pal.accent },
      { g: this.cone(0.11, 0.22, 5), p: [-0.42, -0.53, -0.56], r: [Math.PI, 0, 0.22], c: pal.accent },
    ]), cloth, 0, 0, 0, true);
    cloak.add(skirt);
    parts.cloak = cloak;

    parts.tell = this.shell(b2, '#8fd8ff', 1.2);
    parts.teleAnchor = hat;
    // the bottom lad carries the whole tower, so he is the squash pivot
    parts.pivot = seg0;
    return { root, parts, height: 2.9 };
  }

  dispose() {
    for (const g of this.geos.values()) g.dispose();
    for (const m of this.mats.values()) m.dispose();
    this.geos.clear();
    this.mats.clear();
  }
}

/**
 * Bake a colour into a geometry's vertex stream.
 *
 * `THREE.Color` from a hex string is already in the renderer's linear working
 * space (colour management is on globally), and three does **not** convert
 * vertex colours — so writing the components straight out is the correct thing,
 * and pre-linearizing by hand here would double-convert.
 */
function colorize(g, hex, paint) {
  const p = g.attributes.position;
  const n = p.count;
  const arr = new Float32Array(n * 3);
  _col.set(hex);
  const r0 = _col.r, g0 = _col.g, b0 = _col.b;
  for (let i = 0; i < n; i++) {
    if (paint) {
      _col.setRGB(r0, g0, b0);
      paint(p.getX(i), p.getY(i), p.getZ(i), _col);
      arr[i * 3] = _col.r; arr[i * 3 + 1] = _col.g; arr[i * 3 + 2] = _col.b;
    } else {
      arr[i * 3] = r0; arr[i * 3 + 1] = g0; arr[i * 3 + 2] = b0;
    }
  }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
}
