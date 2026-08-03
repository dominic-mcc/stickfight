import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { AO } from './look.js';

/**
 * CONTACT DARKENING — screen-space ambient occlusion, depth-only.
 *
 * Why this pass exists at all: a 2048 shadow map fitted to a 15m box resolves
 * about 1.5cm per texel, and even that is a *cast* shadow — it can only say the
 * sun is blocked. It says nothing about a pebble sitting in dirt, the seam
 * between two flagstones, the base of a grass tuft, or the 3cm gap under a
 * monster's belly. Without an occlusion term every small object in the frame
 * reads as a decal printed on the ground rather than an object resting on it,
 * and that single missing cue is the loudest "web demo" tell left in the frame.
 *
 * WHAT MAKES THIS ONE CHEAP — four things, in order of how much they mattered.
 *
 *  1. NO NORMAL PREPASS. Every stock three.js AO pass (SSAOPass, GTAOPass, SAO)
 *     re-renders the whole scene with an override material to get view normals.
 *     That doubles the draw calls — ~100 becomes ~200 — against a budget of 150.
 *     Here the normal is reconstructed from depth with a four-tap best-fit
 *     derivative: four texture reads instead of a second scene traversal.
 *
 *  2. THE DEPTH IS FREE. A DepthTexture is attached to the composer's own HDR
 *     targets, so the scene pass that already runs fills it. With MSAA on those
 *     targets three resolves depth inside the blit it already performs for
 *     colour — measured at ~0.1ms. Nothing is drawn twice.
 *
 *  3. THE OCCLUSION LOOP NEVER TOUCHES THE FULL-RES DEPTH BUFFER. One tiny pass
 *     downsamples the 24-bit window-space depth into a half-res R16F buffer of
 *     *linear metres*. Every one of the twelve occlusion taps then reads that
 *     instead: a quarter of the footprint, so it actually stays in cache, and
 *     the per-tap work drops from a mat4 multiply plus a perspective divide to
 *     three multiply-adds. Sampling the real depth texture twelve times per
 *     pixel was, measured, the single most expensive thing in the pass.
 *
 *  4. NO COMPOSITE PASS. The occlusion is multiplied into the frame inside
 *     GradeShader, which was already reading and writing every pixel. A separate
 *     composite would have added a full-res HalfFloat read *and* write — around
 *     50MB of bandwidth per frame — to save nothing. The cost of doing it there
 *     is that AO lands after bloom rather than before; with the bloom threshold
 *     at 1.30 almost nothing in a crevice is bright enough to bloom in the first
 *     place, and the grade's own "don't dim anything hot" gate covers the rest.
 *
 * Total: four full-screen draws, three of them at a quarter of the pixels, and
 * one texture handed to a pass that was already running.
 */

/**
 * THREE SCALES, TWELVE TAPS. A single radius cannot do this job, and the
 * arithmetic says why. At 6m from the camera the projection is ~200px per
 * metre, so an 8cm pebble is 16px across. A 0.6m kernel spans 120px — every one
 * of its taps lands far beyond the pebble, the occluded fraction at the contact
 * line comes out around 5%, and the pebble gets nothing while the dirt around it
 * gets a wide grey smudge. Shrink the kernel to fit the pebble and a 1.4m
 * monster gets no grounding at all, because nothing within 20cm of the floor
 * under its belly is occluded by anything.
 *
 *   NEAR  5 taps — the seam itself: pebbles, planks, grass roots, the edge of a
 *                  boot, the joint between two flagstones.
 *   MID   4 taps — prop bases: barrels, crates, the player's stance.
 *   WIDE  3 taps — the soft pool a whole monster body sits in.
 *
 * They multiply, so a pixel enclosed at every scale (the inside corner where a
 * crate meets the ground) goes properly dark, while a pixel enclosed at one
 * scale gets exactly that scale's worth.
 */
const NEAR_SAMPLES = 5;
const MID_SAMPLES = 4;
const WIDE_SAMPLES = 3;
const MID_START = NEAR_SAMPLES;
const WIDE_START = NEAR_SAMPLES + MID_SAMPLES;
const KERNEL_SIZE = NEAR_SAMPLES + MID_SAMPLES + WIDE_SAMPLES;

/** Deterministic hemisphere kernel: fixed seed, so the look never shifts. */
function buildKernel() {
  let seed = 0x9e3779b9;
  const rnd = () => {
    // xorshift32. A Math.random() kernel would make the AO pattern differ
    // between runs, which turns any A/B screenshot comparison into noise.
    seed ^= seed << 13; seed >>>= 0;
    seed ^= seed >>> 17;
    seed ^= seed << 5; seed >>>= 0;
    return seed / 4294967296;
  };
  const out = [];
  for (const n of [NEAR_SAMPLES, MID_SAMPLES, WIDE_SAMPLES]) {
    for (let i = 0; i < n; i++) {
      const v = new THREE.Vector3(rnd() * 2 - 1, rnd() * 2 - 1, rnd() * 0.9 + 0.1);
      v.normalize();
      // Lengths ramp *within* each ring, so every ring keeps a spread of short
      // and long taps rather than degenerating into a shell.
      const t = (i + 0.5) / n;
      v.multiplyScalar(0.36 + 0.64 * t * t);
      out.push(v);
    }
  }
  return out;
}

const VERT = /* glsl */`
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
}
`;

/**
 * Depth downsample. Window-space 24-bit depth in, half-res linear metres out.
 * Takes the CLOSEST of the four covered texels: a foreground silhouette must
 * survive the downsample, because it is exactly the edge the occlusion is
 * supposed to draw.
 */
const LINEARIZE_FRAG = /* glsl */`
uniform sampler2D tDepth;
uniform vec2  uTexel;      // full-res texel size
uniform float uNear;
uniform float uFar;
varying vec2 vUv;

float linearZ( float d ) {
  float ndc = d * 2.0 - 1.0;
  return ( 2.0 * uNear * uFar ) / ( uFar + uNear - ndc * ( uFar - uNear ) );
}

void main() {
  vec2 o = uTexel * 0.5;
  float a = texture2D( tDepth, vUv + vec2(  o.x,  o.y ) ).x;
  float b = texture2D( tDepth, vUv + vec2( -o.x,  o.y ) ).x;
  float c = texture2D( tDepth, vUv + vec2(  o.x, -o.y ) ).x;
  float d = texture2D( tDepth, vUv + vec2( -o.x, -o.y ) ).x;
  gl_FragColor = vec4( linearZ( min( min( a, b ), min( c, d ) ) ), 0.0, 0.0, 1.0 );
}
`;

const AO_FRAG = /* glsl */`
uniform sampler2D tLinear;  // half-res linear view depth, metres
uniform vec3  uKernel[ ${KERNEL_SIZE} ];
uniform vec3  uRadii;       // near / mid / wide sampling radius, metres
uniform vec3  uWeights;     // how much darkening each ring may contribute
uniform vec4  uProjA;       // proj[0], proj[5], proj[8], proj[9]
uniform vec2  uAOTexel;     // half-res texel size
uniform float uBias;
uniform float uPower;
uniform float uContrast;
uniform vec2  uFade;        // distance at which AO starts / finishes fading out
uniform float uProjScale;   // pixels per metre at one metre
uniform float uMaxRadiusPx; // screen-space cap on the NEAR ring
uniform float uFar;
varying vec2 vUv;

float depthAt( vec2 uv ) { return texture2D( tLinear, uv ).x; }

/**
 * uv + linear depth -> view position, with no matrix and no divide. The two
 * offset terms carry an asymmetric frustum correctly; they are zero for the
 * gameplay camera but cost one multiply-add each and remove a whole class of
 * "why is the AO sliding" bug if anyone ever adds a lens shift.
 */
vec3 viewAt( vec2 uv, float z ) {
  vec2 ndc = uv * 2.0 - 1.0;
  return vec3( ( ndc.x + uProjA.z ) / uProjA.x, ( ndc.y + uProjA.w ) / uProjA.y, -1.0 ) * z;
}

/** View position -> uv. The inverse of viewAt, same two multiply-adds. */
vec2 uvAt( vec3 p ) {
  float w = max( -p.z, 1e-4 );
  return vec2( ( uProjA.x * p.x / w ) - uProjA.z, ( uProjA.y * p.y / w ) - uProjA.w ) * 0.5 + 0.5;
}

/** Interleaved gradient noise — no texture, no banding, stable under motion. */
float ign( vec2 p ) {
  return fract( 52.9829189 * fract( dot( p, vec2( 0.06711056, 0.00583715 ) ) ) );
}

/** One occlusion tap: 1 when the depth buffer holds something in front of the
 *  sample point, faded out by the range check. */
float occludeAt( vec3 sp, float z, float rad, float bias ) {
  vec2 suv = uvAt( sp );
  // A sample that walks off screen carries no information; treating it as open
  // is the only choice that does not draw a dark border round the viewport.
  float inside = step( 0.0, suv.x ) * step( suv.x, 1.0 ) *
                 step( 0.0, suv.y ) * step( suv.y, 1.0 );
  float sz = depthAt( clamp( suv, 0.0, 1.0 ) );
  float diff = ( -sp.z ) - sz;
  // Range check. Without it a foreground silhouette occludes everything behind
  // it and every object in the scene wears a black halo.
  float range = smoothstep( 0.0, 1.0, rad / max( abs( z - sz ), 1e-4 ) );
  return step( bias, diff ) * range * inside;
}

void main() {
  float z = depthAt( vUv );
  // The sky dome writes no depth, so anything still at the clear value is sky
  // and must stay perfectly open — occluded sky is an instant tell.
  if ( z >= uFar * 0.98 ) { gl_FragColor = vec4( 1.0 ); return; }

  // Far geometry gets no AO: at half res the pattern under-resolves past ~20m
  // and the term degenerates into crawling noise on the arena wall.
  float fade = 1.0 - smoothstep( uFade.x, uFade.y, z );
  if ( fade <= 0.002 ) { gl_FragColor = vec4( 1.0 ); return; }

  vec3 P = viewAt( vUv, z );

  // Normal from depth: four taps, best-fit derivative. Taking the *closer* of
  // the two neighbours on each axis is what stops a silhouette edge producing a
  // sideways normal and haloing whatever is behind it.
  vec2 ex = vec2( uAOTexel.x, 0.0 );
  vec2 ey = vec2( 0.0, uAOTexel.y );
  vec3 pr = viewAt( vUv + ex, depthAt( vUv + ex ) );
  vec3 pl = viewAt( vUv - ex, depthAt( vUv - ex ) );
  vec3 pu = viewAt( vUv + ey, depthAt( vUv + ey ) );
  vec3 pd = viewAt( vUv - ey, depthAt( vUv - ey ) );
  vec3 dx = abs( pr.z - P.z ) < abs( pl.z - P.z ) ? ( pr - P ) : ( P - pl );
  vec3 dy = abs( pu.z - P.z ) < abs( pd.z - P.z ) ? ( pu - P ) : ( P - pd );
  vec3 nrm = cross( dx, dy );
  float nl = length( nrm );
  if ( nl < 1e-9 ) { gl_FragColor = vec4( 1.0 ); return; }
  nrm /= nl;
  // Front-facing: the view ray to this pixel is P itself, so a visible surface
  // must satisfy dot( N, P ) < 0.
  nrm *= -sign( dot( nrm, P ) );

  // World-space radii, each clamped in *screen* space. Without the clamp the
  // wide ring spans a third of the screen when the camera is 1.5m from a
  // monster, its three taps land far apart, and the result is sparkle rather
  // than occlusion.
  float capN = uMaxRadiusPx * z / uProjScale;
  vec3 rad = min( uRadii, vec3( capN, capN * 2.4, capN * 5.0 ) );

  // Per-pixel rotation of the kernel. Twelve fixed directions would print a
  // visible twelve-lobed rosette across every flat surface in the game.
  float a = 6.2831853 * ign( gl_FragCoord.xy );
  vec3 rv = vec3( cos( a ), sin( a ), 0.0 );
  vec3 tang = normalize( rv - nrm * dot( rv, nrm ) );
  mat3 tbn = mat3( tang, cross( nrm, tang ), nrm );

  // Bias scales with the ring: over 1.5m the depth slope across one sample step
  // is large enough that a tight bias would make any inclined surface occlude
  // itself and wash the whole ground plane grey.
  vec3 bias = uBias * rad / uRadii.x;

  float occN = 0.0;
  for ( int i = 0; i < ${NEAR_SAMPLES}; i ++ ) {
    occN += occludeAt( P + tbn * uKernel[ i ] * rad.x, z, rad.x, bias.x );
  }
  float occM = 0.0;
  for ( int i = ${MID_START}; i < ${WIDE_START}; i ++ ) {
    occM += occludeAt( P + tbn * uKernel[ i ] * rad.y, z, rad.y, bias.y );
  }
  float occW = 0.0;
  for ( int i = ${WIDE_START}; i < ${KERNEL_SIZE}; i ++ ) {
    occW += occludeAt( P + tbn * uKernel[ i ] * rad.z, z, rad.z, bias.z );
  }

  vec3 occ = vec3(
    occN / float( ${NEAR_SAMPLES} ),
    occM / float( ${MID_SAMPLES} ),
    occW / float( ${WIDE_SAMPLES} )
  );
  occ = pow( clamp( occ, 0.0, 1.0 ), vec3( uPower ) );

  vec3 term = 1.0 - uWeights * occ;
  float ao = term.x * term.y * term.z;

  // OPENNESS GAMMA, and this is the number that decides whether the pass is
  // visible at all. Geometric occlusion from small objects is genuinely small:
  // an 8cm pebble subtends roughly 15% of the hemisphere at its own contact
  // line, so the raw estimate lands near 0.88 and a straight multiply is
  // invisible on screen. Every shipped AO exaggerates here. It is safe
  // *because* the estimate is ~0 on open ground, where pow() leaves 1.0
  // untouched, so the whole curve is spent on pixels that really do have
  // geometry hanging over them.
  ao = pow( ao, uContrast );

  gl_FragColor = vec4( mix( 1.0, ao, fade ), 0.0, 0.0, 1.0 );
}
`;

const BLUR_FRAG = /* glsl */`
uniform sampler2D tLinear;
uniform sampler2D tAO;
uniform vec2  uDir;         // half-res texel step, one axis per invocation
uniform float uDepthSigma;
varying vec2 vUv;

float depthAt( vec2 uv ) { return texture2D( tLinear, uv ).x; }

/** One gaussian tap, weighted down across a depth discontinuity. */
void tap( vec2 uv, float w0, float centre, float tol, inout float sum, inout float wsum ) {
  float w = w0 * exp( -abs( depthAt( uv ) - centre ) / tol );
  sum += texture2D( tAO, uv ).r * w;
  wsum += w;
}

void main() {
  float centre = depthAt( vUv );

  // THE TOLERANCE IS RELATIVE TO DEPTH, and that is not a refinement — it is the
  // difference between this pass working and printing horizontal stripes across
  // the entire floor. An absolute tolerance behaves completely differently on
  // the two axes when the camera looks along a ground plane: depth barely
  // changes across a row, so the horizontal pass blurs freely, while a few
  // pixels vertically can be half a metre further away, so the vertical pass
  // rejects nearly every tap. The AO ends up smoothed in x and raw in y, and
  // half-resolution sampling noise becomes banding you cannot unsee.
  // A percentage-of-depth tolerance treats both axes alike and still collapses
  // on a real silhouette, where the jump is many times larger.
  float tol = max( centre * uDepthSigma, 0.02 );

  float sum = texture2D( tAO, vUv ).r * 0.227027;
  float wsum = 0.227027;

  // Five-tap linear-sampled gaussian — nine taps' worth of reach for five reads.
  tap( vUv + uDir * 1.384615, 0.316216, centre, tol, sum, wsum );
  tap( vUv - uDir * 1.384615, 0.316216, centre, tol, sum, wsum );
  tap( vUv + uDir * 3.230769, 0.070270, centre, tol, sum, wsum );
  tap( vUv - uDir * 3.230769, 0.070270, centre, tol, sum, wsum );

  gl_FragColor = vec4( sum / max( wsum, 1e-4 ), 0.0, 0.0, 1.0 );
}
`;

const _kernel = buildKernel();

/** Normalise a colour to unit luma so it can only rotate hue (look.js rule 2). */
export function unitLuma(hex) {
  const c = new THREE.Color(hex);
  const l = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  return c.multiplyScalar(1 / Math.max(l, 1e-4));
}

function makeRT(name, type, format, filter = THREE.LinearFilter) {
  const rt = new THREE.WebGLRenderTarget(1, 1, {
    format,
    type,
    minFilter: filter,
    magFilter: filter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  rt.texture.name = name;
  return rt;
}

export class AOPass extends Pass {
  /** Produces a texture; never writes the composer's colour buffers. */
  needsSwap = false;

  #width = 1;
  #height = 1;

  constructor(camera) {
    super();
    this.camera = camera;
    this.scale = AO.scale;

    // Linear depth in metres. R16F, not R8: at 8-bit the quantisation across a
    // 22m AO range is 9cm, which is larger than the near sampling radius.
    // NEAREST, not linear: bilinear across a silhouette invents a depth that
    // exists nowhere in the scene, and every one of those invented samples turns
    // into a dark halo round the object's edge.
    this.linearRT = makeRT('aoLinearDepth', THREE.HalfFloatType, THREE.RedFormat, THREE.NearestFilter);
    // Occlusion is scalar and always in [0,1]; 8 bits plus the blur is plenty.
    this.aoRT = makeRT('aoRaw', THREE.UnsignedByteType, THREE.RedFormat);
    this.blurRT = makeRT('aoBlur', THREE.UnsignedByteType, THREE.RedFormat);

    const fullTexel = new THREE.Vector2(1 / 1920, 1 / 1080);
    const aoTexel = new THREE.Vector2(1 / 960, 1 / 540);
    const projA = new THREE.Vector4(1, 1, 0, 0);

    this.linearMaterial = new THREE.ShaderMaterial({
      name: 'AOLinearize',
      uniforms: {
        tDepth: { value: null },
        uTexel: { value: fullTexel },
        uNear: { value: 0.1 },
        uFar: { value: 200 },
      },
      vertexShader: VERT,
      fragmentShader: LINEARIZE_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this.aoMaterial = new THREE.ShaderMaterial({
      name: 'AO',
      uniforms: {
        tLinear: { value: this.linearRT.texture },
        uKernel: { value: _kernel },
        uRadii: { value: new THREE.Vector3(...AO.radii) },
        uWeights: { value: new THREE.Vector3(...AO.weights) },
        uProjA: { value: projA },
        uAOTexel: { value: aoTexel },
        uBias: { value: AO.bias },
        uPower: { value: AO.power },
        uContrast: { value: AO.contrast },
        uFade: { value: new THREE.Vector2(AO.fadeStart, AO.fadeEnd) },
        uProjScale: { value: 1000 },
        uMaxRadiusPx: { value: AO.maxRadiusPx },
        uFar: { value: 200 },
      },
      vertexShader: VERT,
      fragmentShader: AO_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this.blurMaterial = new THREE.ShaderMaterial({
      name: 'AOBlur',
      uniforms: {
        tLinear: { value: this.linearRT.texture },
        tAO: { value: null },
        uDir: { value: new THREE.Vector2() },
        uDepthSigma: { value: AO.blurDepthSigma },
      },
      vertexShader: VERT,
      fragmentShader: BLUR_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this.quad = new FullScreenQuad(this.linearMaterial);
  }

  /** The blurred occlusion buffer. GradeShader multiplies the frame by this. */
  get texture() { return this.aoRT.texture; }

  setSize(width, height) {
    this.#width = width;
    this.#height = height;
    const w = Math.max(2, Math.round(width * this.scale));
    const h = Math.max(2, Math.round(height * this.scale));
    this.linearRT.setSize(w, h);
    this.aoRT.setSize(w, h);
    this.blurRT.setSize(w, h);
    this.linearMaterial.uniforms.uTexel.value.set(1 / Math.max(1, width), 1 / Math.max(1, height));
    this.aoMaterial.uniforms.uAOTexel.value.set(1 / w, 1 / h);
  }

  /** Re-scale the AO buffers without a full composer resize (quality tiers). */
  setScale(scale) {
    if (scale === this.scale) return;
    this.scale = scale;
    this.setSize(this.#width, this.#height);
  }

  render(renderer, writeBuffer, readBuffer) {
    // The composer ping-pongs its two HDR targets, so which one holds this
    // frame's depth alternates. Taking it from readBuffer — the buffer the scene
    // pass just wrote into — is correct every frame without tracking parity.
    const depth = readBuffer.depthTexture;
    if (!depth) return;

    const cam = this.camera;
    const e = cam.projectionMatrix.elements;

    const lu = this.linearMaterial.uniforms;
    lu.tDepth.value = depth;
    lu.uNear.value = cam.near;
    lu.uFar.value = cam.far;

    const au = this.aoMaterial.uniforms;
    au.uProjA.value.set(e[0], e[5], e[8], e[9]);
    au.uFar.value = cam.far;
    // Pixels per metre at one metre of depth — the conversion the screen-space
    // radius clamp needs. projectionMatrix[1][1] is already 1/tan(fovY/2).
    au.uProjScale.value = 0.5 * this.#height * e[5];

    const prevTarget = renderer.getRenderTarget();

    // 1 — downsample window depth into half-res linear metres
    this.quad.material = this.linearMaterial;
    renderer.setRenderTarget(this.linearRT);
    this.quad.render(renderer);

    // 2 — occlusion at half res
    this.quad.material = this.aoMaterial;
    renderer.setRenderTarget(this.aoRT);
    this.quad.render(renderer);

    // 3 — separable depth-aware blur, horizontal then vertical, back into aoRT
    const bu = this.blurMaterial.uniforms;
    this.quad.material = this.blurMaterial;
    bu.tAO.value = this.aoRT.texture;
    bu.uDir.value.set(1 / this.aoRT.width, 0);
    renderer.setRenderTarget(this.blurRT);
    this.quad.render(renderer);

    bu.tAO.value = this.blurRT.texture;
    bu.uDir.value.set(0, 1 / this.aoRT.height);
    renderer.setRenderTarget(this.aoRT);
    this.quad.render(renderer);

    renderer.setRenderTarget(prevTarget);
  }

  dispose() {
    this.linearRT.dispose();
    this.aoRT.dispose();
    this.blurRT.dispose();
    this.linearMaterial.dispose();
    this.aoMaterial.dispose();
    this.blurMaterial.dispose();
    this.quad.dispose();
  }
}
