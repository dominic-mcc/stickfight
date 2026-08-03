import * as THREE from 'three';
import { LUMA } from './glsl.js';
import { SURFACE, CHARACTER } from './look.js';

/**
 * The shared stylized shading model.
 *
 * Every surface in the game — the photoreal scanned player rig, the code-built
 * cartoon monsters, the arena — goes through MeshStandardMaterial patched with
 * two extra terms:
 *
 *   1. a Fresnel RIM LIGHT added to outgoing radiance, gated by a world rim
 *      direction so it wraps one side of a silhouette instead of outlining the
 *      whole mesh like a selection highlight;
 *   2. optional TOON BANDING that quantizes the *direct diffuse lighting*
 *      (never the albedo) into soft steps, with a cool tint in the shadow band.
 *
 * That combination is the whole reason a 50k-triangle photoscan and a lumpy
 * procedural blob read as one world: they share a lighting response.
 *
 * Both terms are per-material uniforms. Feature selection is done with #defines
 * so three's program cache collapses every material with the same feature set
 * onto ONE compiled program — 40 monsters cost one shader compile, not 40.
 */

const BLACK = new THREE.Color(0, 0, 0);

/** Injected once at the top of the fragment shader for every stylized material. */
const HEADER = /* glsl */`
uniform float uRim;
uniform float uRimPower;
uniform float uRimWrap;
uniform vec3  uRimColor;
uniform float uBand;
uniform float uBandSteps;
uniform float uBandSoft;
uniform vec3  uBandShadowTint;
uniform vec3  uRimDirView;
uniform float uRimGain;
uniform float uRimFadeLo;
uniform float uRimFadeHi;
uniform float uGradeSat;
uniform float uGradeContrast;
uniform vec3  uGradeTint;
uniform float uGradeLift;
uniform float uGradeLiftRange;
${LUMA}
`;

/**
 * Runs right after <aomap_fragment>, i.e. once all direct light has been
 * accumulated but before totalDiffuse is formed.
 */
const BAND_INJECT = /* glsl */`
#ifdef STYLIZED_BAND
{
  // Divide the albedo back out so we quantize the LIGHT, not the texture.
  // Banding the final colour posterises every freckle and cloth weave with it.
  float albLum = max( dot( diffuseColor.rgb, LUMA ), 1e-3 );
  float lit = dot( reflectedLight.directDiffuse, LUMA ) / albLum;

  float x = lit * uBandSteps;
  float f = floor( x );
  float g = x - f;
  // A hard floor() crawls and aliases along curved silhouettes at 1080p, so the
  // step edge gets a smoothstep whose width is authored per material.
  float s = smoothstep( 0.5 - uBandSoft, 0.5 + uBandSoft, g );
  float banded = ( f + s ) / uBandSteps;

  float ratio = clamp( banded / max( lit, 1e-4 ), 0.0, 4.0 );
  // Darker bands drift cool: pure luminance steps look like a lighting bug,
  // a hue shift into the fill colour looks like a decision.
  vec3 tint = mix( uBandShadowTint, vec3( 1.0 ), clamp( banded, 0.0, 1.0 ) );
  reflectedLight.directDiffuse *= mix( vec3( 1.0 ), ratio * tint, uBand );
}
#endif
`;

/**
 * Runs immediately before <opaque_fragment>, where outgoingLight is final.
 *
 * The rim exists for ONE reason: to lift a dark silhouette off a dark
 * background. So it is gated three ways — by Fresnel (edges only), by the
 * back-light direction (shadow side only), and — the one that was missing —
 * by how bright the pixel already is. Without the brightness gate the term
 * fires hardest on smooth bright convex surfaces, which is precisely how the
 * cream hard hat ended up as a clipped white blob wearing a bloom halo, and
 * how thin grass blades (Fresnel ~1 along their whole length) turned into
 * glowing cyan spikes. Bright pixels do not need separation help.
 */
const RIM_INJECT = /* glsl */`
#ifdef STYLIZED_RIM
{
  float fres = pow( 1.0 - saturate( dot( geometryNormal, geometryViewDir ) ), uRimPower );
  // Gate by the back-light direction: a rim on the key-lit side reads as haze,
  // a rim on the shadow side reads as separation. We only want the second.
  float side = smoothstep( -0.45, 0.75, dot( geometryNormal, uRimDirView ) );
  // Brightness gate: full strength in the darks, gone by the time the surface
  // is already reading as lit.
  float already = dot( outgoingLight, LUMA );
  float head = 1.0 - smoothstep( uRimFadeLo, uRimFadeHi, already );
  float rimAmt = fres * mix( 1.0, side, uRimWrap ) * uRim * uRimGain * head;
  // Tinting partly by albedo stops the rim looking like a sticker on dark props.
  outgoingLight += rimAmt * uRimColor * mix( vec3( 1.0 ), diffuseColor.rgb + 0.25, 0.45 );
}
#endif
`;

/** Runs right after <map_fragment>: grades the sampled albedo before lighting. */
const GRADE_INJECT = /* glsl */`
#ifdef STYLIZED_GRADE
{
  float lum = dot( diffuseColor.rgb, LUMA );
  diffuseColor.rgb = mix( vec3( lum ), diffuseColor.rgb, uGradeSat );
  // Contrast pivots on 18% grey because we are in linear space here; pivoting
  // on 0.5 would crush the midtones of a scanned albedo into mud.
  diffuseColor.rgb = 0.18 * pow( max( diffuseColor.rgb, 1e-5 ) / 0.18, vec3( uGradeContrast ) );
  // Albedo toe lift. The player's work jacket scans out near 0.015 linear;
  // any light rig at all renders that as a hole in the frame. Lifting only
  // the bottom of the range turns it into dark navy cloth whose normal map
  // and seams are actually visible, without touching the hard hat or skin.
  diffuseColor.rgb += uGradeLift *
    ( 1.0 - smoothstep( vec3( 0.0 ), vec3( uGradeLiftRange ), diffuseColor.rgb ) );
  diffuseColor.rgb *= uGradeTint;
}
#endif
`;

export class MaterialLibrary {
  /** Uniform objects shared by reference across every material. One write updates all. */
  shared = {
    uRimDirView: { value: new THREE.Vector3(0, 0, 1) },
    // Light enough that a shadow band reads as "cool shade" rather than as a
    // saturated indigo stain — the old '#7d86c8' was dark and chromatic enough
    // to tint half the arena floor blue on its own.
    uBandShadowTint: { value: new THREE.Color(SURFACE.bandShadowTint) },
    // One global handle on every rim in the game. Materials across five
    // subsystems author rim between 0.3 and 1.8; this is how the art direction
    // stays in charge of the total without reaching into their files.
    uRimGain: { value: SURFACE.rimGain },
    uRimFadeLo: { value: SURFACE.rimFadeLo },
    uRimFadeHi: { value: SURFACE.rimFadeHi },
  };

  #materials = new Set();
  #keyed = new Map();

  /**
   * The prefiltered sky, handed over by RenderSystem once it is baked.
   *
   * three overrides `material.envMapIntensity` with `scene.environmentIntensity`
   * for any material that has no envMap of its own — so a per-material
   * reflection strength is only honoured if we bind the map explicitly. We do
   * that on demand rather than always, because binding it costs a texture unit.
   */
  environment = null;

  /** World-space direction *towards* the rim light; set by the light rig. */
  rimWorldDir = new THREE.Vector3(-0.35, 0.3, -0.88).normalize();

  /**
   * The one material factory. Callers outside src/render/ must use this rather
   * than constructing MeshStandardMaterial, or their objects miss the rim/band
   * treatment and visibly fall out of the art direction.
   *
   * @param {object} o
   * @param {string|number} [o.color]      sRGB hex, linearized by three
   * @param {number} [o.roughness]
   * @param {number} [o.metalness]
   * @param {number} [o.rim]               rim strength, 0 disables the term entirely
   * @param {number} [o.band]              toon banding amount, 0 = smooth PBR
   * @param {string} [o.key]               memo key — identical keys share one instance
   */
  makeMaterial(o = {}) {
    if (o.key && this.#keyed.has(o.key)) return this.#keyed.get(o.key);

    const rim = o.rim ?? 0.85;
    const band = o.band ?? 0.0;
    const grade = o.saturation !== undefined || o.contrast !== undefined || o.tint !== undefined;

    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(o.color ?? '#c9c9d2'),
      roughness: o.roughness ?? 0.72,
      metalness: o.metalness ?? 0.0,
      emissive: o.emissive ? new THREE.Color(o.emissive) : BLACK.clone(),
      emissiveIntensity: o.emissiveIntensity ?? 1.0,
      map: o.map ?? null,
      normalMap: o.normalMap ?? null,
      roughnessMap: o.roughnessMap ?? null,
      metalnessMap: o.metalnessMap ?? null,
      aoMap: o.aoMap ?? null,
      alphaMap: o.alphaMap ?? null,
      envMapIntensity: o.envMapIntensity ?? 1.0,
      flatShading: o.flatShading ?? false,
      transparent: o.transparent ?? false,
      opacity: o.opacity ?? 1.0,
      depthWrite: o.depthWrite ?? !(o.transparent ?? false),
      side: o.side ?? THREE.FrontSide,
      vertexColors: o.vertexColors ?? false,
      alphaTest: o.alphaTest ?? 0,
      // 8-bit gradients across a large soft-lit surface band badly; the extra
      // noise costs nothing and kills the rings on the arena floor.
      dithering: true,
      name: o.name ?? 'stylized',
    });

    if (o.normalScale !== undefined && mat.normalMap) {
      mat.normalScale.set(o.normalScale, o.normalScale);
    }
    this.#bindEnv(mat, o.envMapIntensity);

    this.#attach(mat, {
      rim,
      // Higher than the usual 2.0 Fresnel: a broad rim on a stylized silhouette
      // reads as a blown specular blob once bloom gets hold of it, a tight one
      // reads as an edge.
      rimPower: o.rimPower ?? SURFACE.rimPower,
      rimWrap: o.rimWrap ?? 0.85,
      // Near-white with the faintest sky in it. The old '#a9e4ff' was a fully
      // saturated cyan, which is what made every grass blade in the arena read
      // as a glowing blue-white spike rather than as vegetation.
      rimColor: o.rimColor ?? SURFACE.rimColor,
      band,
      bandSteps: o.bandSteps ?? 3.0,
      bandSoft: o.bandSoft ?? 0.16,
      grade,
      saturation: o.saturation ?? 1.0,
      contrast: o.contrast ?? 1.0,
      tint: o.tint ?? '#ffffff',
      lift: o.lift ?? 0.0,
      liftRange: o.liftRange ?? 0.1,
    });

    if (o.key) this.#keyed.set(o.key, mat);
    return mat;
  }

  /**
   * The player's material. The scan is photoreal and the world is not, so on
   * top of the shared rim/band model it gets an albedo grade (saturation,
   * linear-space contrast, warm tint) that pulls the skin towards the palette.
   *
   * The three textures share one ORM sampler: three reads R from aoMap, G from
   * roughnessMap and B from metalnessMap, so assigning the same texture to all
   * three slots is the correct channel mapping and costs one texture unit.
   */
  makeCharacterMaterial(assets, o = {}) {
    const has = (k) => !!assets?.has?.(k);
    const base = has('playerBase') ? assets.get('playerBase') : null;
    const normal = has('playerNormal') ? assets.get('playerNormal') : null;
    const orm = has('playerORM') ? assets.get('playerORM') : null;

    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(o.color ?? '#ffffff'),
      map: base,
      normalMap: normal,
      aoMap: orm,
      roughnessMap: orm,
      metalnessMap: orm,
      roughness: o.roughness ?? 1.0,   // multiplied by the ORM green channel
      metalness: o.metalness ?? 1.0,   // multiplied by the ORM blue channel
      envMapIntensity: o.envMapIntensity ?? 1.0,
      // The scan's baked AO is studio-strength and stacks on top of a real
      // shadow map plus a real hemisphere. At 0.85 it closed every fold of the
      // dark work jacket to solid black; 0.55 keeps the contact darkening that
      // makes the scan feel three-dimensional and stops there.
      aoMapIntensity: o.aoMapIntensity ?? CHARACTER.aoIntensity,
      dithering: true,
      name: 'player-skin',
    });

    if (orm) {
      // Channel 0 = the rig's only UV set. Without this three looks for uv1 and
      // silently drops AO on a mesh that has none.
      orm.channel = 0;
    }
    if (normal) {
      const ns = o.normalScale ?? CHARACTER.normalScale;
      mat.normalScale.set(ns, ns);
    }
    this.#bindEnv(mat, o.envMapIntensity);

    this.#attach(mat, {
      // Was 1.35 with a broad 2.6 Fresnel, on a character wearing a smooth
      // cream dome. That is the worst possible combination: the hat caught the
      // widest, strongest rim in the scene, clipped, and bloomed into a halo.
      // Tighter and weaker, plus the brightness gate in RIM_INJECT, means the
      // rim now does what it is for — edging the dark jacket against the dark
      // ground — and leaves the hat's own shading alone.
      rim: o.rim ?? CHARACTER.rim,
      rimPower: o.rimPower ?? CHARACTER.rimPower,
      rimWrap: o.rimWrap ?? CHARACTER.rimWrap,
      rimColor: o.rimColor ?? CHARACTER.rimColor,
      // Just enough banding to bind the scan to the cartoon lighting without
      // turning skin into plastic. Above ~0.25 the face starts to look masked.
      band: o.band ?? CHARACTER.band,
      bandSteps: o.bandSteps ?? CHARACTER.bandSteps,
      bandSoft: o.bandSoft ?? CHARACTER.bandSoft,
      grade: true,
      saturation: o.saturation ?? CHARACTER.saturation,
      // Was 1.1. A >1 contrast in linear space pushes everything below 18%
      // grey *down*, so it was actively deepening the one part of the texture
      // that could least afford it. Flat curve + toe lift instead.
      contrast: o.contrast ?? CHARACTER.contrast,
      tint: o.tint ?? CHARACTER.tint,
      lift: o.lift ?? CHARACTER.lift,
      liftRange: o.liftRange ?? CHARACTER.liftRange,
    });

    return mat;
  }

  /**
   * Unlit/additive surfaces for VFX. toneMapped=false is meaningless inside the
   * composer (the whole frame is graded at the end) but is kept correct so the
   * material still behaves if something renders it outside the post stack.
   */
  makeUnlitMaterial(o = {}) {
    return new THREE.MeshBasicMaterial({
      color: new THREE.Color(o.color ?? '#ffffff'),
      map: o.map ?? null,
      transparent: o.transparent ?? true,
      opacity: o.opacity ?? 1.0,
      blending: o.additive === false ? THREE.NormalBlending : THREE.AdditiveBlending,
      depthWrite: o.depthWrite ?? false,
      depthTest: o.depthTest ?? true,
      side: o.side ?? THREE.DoubleSide,
      toneMapped: false,
      vertexColors: o.vertexColors ?? false,
      name: o.name ?? 'stylized-unlit',
    });
  }

  /** Bind the sky probe explicitly, but only when the caller asked for a
   *  non-default reflection strength — otherwise the scene-wide value applies. */
  #bindEnv(mat, intensity) {
    if (intensity === undefined || !this.environment) return;
    mat.envMap = this.environment;
    mat.envMapIntensity = intensity;
  }

  /** Patch a standard material with the stylized terms. */
  #attach(mat, p) {
    const u = {
      uRim: { value: p.rim },
      uRimPower: { value: p.rimPower },
      uRimWrap: { value: p.rimWrap },
      uRimColor: { value: new THREE.Color(p.rimColor) },
      uBand: { value: p.band },
      uBandSteps: { value: p.bandSteps },
      uBandSoft: { value: p.bandSoft },
      uGradeSat: { value: p.saturation },
      uGradeContrast: { value: p.contrast },
      uGradeTint: { value: new THREE.Color(p.tint) },
      uGradeLift: { value: p.lift ?? 0.0 },
      uGradeLiftRange: { value: p.liftRange ?? 0.1 },
    };

    const useRim = p.rim > 0;
    const useBand = p.band > 0;
    const useGrade = !!p.grade;

    mat.defines = mat.defines || {};
    if (useRim) mat.defines.STYLIZED_RIM = '';
    if (useBand) mat.defines.STYLIZED_BAND = '';
    if (useGrade) mat.defines.STYLIZED_GRADE = '';

    mat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, u, this.shared);

      shader.fragmentShader = HEADER + shader.fragmentShader;
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <map_fragment>', '#include <map_fragment>' + GRADE_INJECT)
        .replace('#include <aomap_fragment>', '#include <aomap_fragment>' + BAND_INJECT)
        .replace('#include <opaque_fragment>', RIM_INJECT + '#include <opaque_fragment>');
    };

    // Program identity is the feature set, not the instance. Without this three
    // hashes onBeforeCompile.toString() — same text for every material — and we
    // would silently share a program between variants with different #defines.
    const variant = `stylized|${useRim ? 'r' : ''}${useBand ? 'b' : ''}${useGrade ? 'g' : ''}`;
    mat.customProgramCacheKey = () => variant;

    mat.userData.stylized = u;
    // Remembered so a quality downgrade can scale reflections without
    // destroying the authored per-material value.
    mat.userData.baseEnvIntensity = mat.envMapIntensity ?? 1;
    mat.userData.setRim = (v) => { u.uRim.value = v; };
    mat.userData.setBand = (v) => { u.uBand.value = v; };
    mat.userData.setRimColor = (c) => { u.uRimColor.value.set(c); };

    this.#materials.add(mat);
  }

  /**
   * Per-frame shared-uniform refresh. The rim direction lives in view space in
   * the shader (that's where three's normals are), so it is re-derived from the
   * camera every frame — one transform for the entire scene.
   */
  update(camera) {
    this.shared.uRimDirView.value
      .copy(this.rimWorldDir)
      .transformDirection(camera.matrixWorldInverse);
  }

  /**
   * Quality tier hook. Only materials that bound the probe themselves need
   * touching; the rest follow scene.environmentIntensity, which RenderSystem
   * scales in one write.
   */
  setEnvIntensity(scale) {
    for (const m of this.#materials) {
      if (m.envMap) m.envMapIntensity = (m.userData.baseEnvIntensity ?? 1) * scale;
    }
  }

  dispose() {
    for (const m of this.#materials) m.dispose();
    this.#materials.clear();
    this.#keyed.clear();
  }
}
