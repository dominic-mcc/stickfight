import * as THREE from 'three';
import { ACES, SRGB, LUMA, FULLSCREEN_VERT } from './glsl.js';
import { unitLuma } from './AOPass.js';
import { AO, GRADE } from './look.js';

/**
 * The final pass. Everything upstream (scene render, bloom) happens in linear
 * HDR inside HalfFloat targets; this is the only place the image is turned into
 * something a monitor can show, so it owns:
 *
 *   chromatic aberration -> split tone -> saturation -> contrast -> toe lift
 *   -> highlight shoulder -> ACES -> sRGB -> vignette -> film grain
 *
 * The grade runs BEFORE the tonemapper because a filmic curve should react to
 * the graded image; grading after ACES only pushes already-compressed values
 * around and the highlights go plastic.
 *
 * THE SPLIT TONE IS LUMA-NORMALISED, and that is not a detail. The previous
 * version multiplied the frame by `#9fb4ff`, which is linear (0.36, 0.46, 1.0):
 * a straight 64% cut to red across every pixel whose luma sat below ~0.5, i.e.
 * nearly the whole image. That one line is why warm dirt rendered as blue mud,
 * why light albedos turned teal, and why the scene read as night. Tints here
 * are divided by their own luma before use, so they rotate hue and cannot
 * change exposure no matter how saturated they are authored.
 */

const FRAG = /* glsl */`
uniform sampler2D tDiffuse;
uniform vec2  uTexel;
uniform float uAspect;
uniform float uTime;
uniform float uExposure;
uniform float uSaturation;
uniform float uContrast;
uniform vec3  uShadowTint;
uniform vec3  uHighlightTint;
uniform float uSplit;
uniform float uLift;
uniform float uLiftRange;
uniform float uKnee;
uniform float uShoulder;
uniform float uVignette;
uniform float uVignetteSoft;
uniform float uAberration;
uniform float uGrain;
uniform float uPunch;
uniform sampler2D tAO;
uniform float uAO;
uniform vec3  uAOTint;
uniform float uAOTintAmount;
uniform vec2  uAOHot;
uniform float uAODebug;
varying vec2 vUv;

${LUMA}
${ACES}
${SRGB}

float grainHash( vec2 p, float t ) {
  vec3 p3 = fract( vec3( p.xyx ) * 0.1031 + t );
  p3 += dot( p3, p3.yzx + 33.33 );
  return fract( ( p3.x + p3.y ) * p3.z );
}

/** Unit-luma tint: hue only, never exposure. */
vec3 hueOnly( vec3 c ) {
  return c / max( dot( c, LUMA ), 1e-4 );
}

void main() {
  vec2 c = vUv - 0.5;
  float r2 = dot( c, c );

  vec3 col;
#ifdef USE_ABERRATION
  // Offset grows with r^2 so the centre of frame — where the player is — stays
  // pin sharp and only the corners get the lens fringe.
  vec2 off = c * r2 * uAberration;
  col.r = texture2D( tDiffuse, vUv + off ).r;
  col.g = texture2D( tDiffuse, vUv ).g;
  col.b = texture2D( tDiffuse, vUv - off ).b;
#else
  col = texture2D( tDiffuse, vUv ).rgb;
#endif
  col = max( col, 0.0 );

  // --- contact darkening ----------------------------------------------------
  // AOPass produces the occlusion buffer; it is applied HERE rather than in a
  // pass of its own purely for bandwidth — this shader was already reading and
  // writing every pixel, and a separate composite would have added a full-res
  // HalfFloat read and write for nothing.
  //
  // The tint is not decoration. Outdoors, ambient occlusion occludes the *sky*,
  // which is the cool source in this rig, while the warm key still rakes in from
  // the side. A crevice therefore loses blue faster than red and goes warm-dark,
  // while a cast shadow — lit by the sky and nothing else — stays cool. Keeping
  // those two kinds of dark different is most of what makes the frame read as
  // lit rather than dimmed. Like every other tint in this file the colour is
  // luma-normalised, so the ( 1.0 - k ) factor does all of the darkening and
  // the tint only rotates hue.
  if ( uAO > 0.0 ) {
    float ao = texture2D( tAO, vUv ).r;
    if ( uAODebug > 0.5 ) { gl_FragColor = vec4( linearToSRGB( vec3( ao ) ), 1.0 ); return; }
    float k = ( 1.0 - ao ) * uAO;
    // Never dim something that is genuinely emitting. Additive VFX, the torches
    // and the sun disc live far above 1.0 here, and an impact flash that goes
    // dull because it happens to sit in a crease is worse than no AO at all.
    k *= 1.0 - smoothstep( uAOHot.x, uAOHot.y, dot( col, LUMA ) );
    col *= ( 1.0 - k ) * mix( vec3( 1.0 ), uAOTint, uAOTintAmount * k );
  }

  // --- grade, still linear HDR ---------------------------------------------
  float lum = dot( col, LUMA );

  // Split tone: cool the shadows, warm the highlights. Both tints are
  // normalised to unit luma, so this is a pure hue rotation — it can never
  // darken a channel the way a raw multiply does. The 0.45 pivot is roughly
  // mid-grey in linear space for this exposure.
  vec3 tint = mix( hueOnly( uShadowTint ), hueOnly( uHighlightTint ),
                   smoothstep( 0.0, 0.45, lum ) );
  col *= mix( vec3( 1.0 ), tint, uSplit );

  col = mix( vec3( lum ), col, uSaturation );
  col = max( col, 1e-5 );
  // Power contrast pivoted on 18% grey: the linear-space mid tone.
  col = 0.18 * pow( col / 0.18, vec3( uContrast ) );

  // Filmic toe. Lifts ONLY the deepest values, on a curve that is already back
  // to zero by uLiftRange — so a near-black work jacket becomes readable dark
  // cloth with visible normal-map detail, while the ground and sky are
  // untouched. A global lift would just milk the frame.
  col += uLift * ( 1.0 - smoothstep( vec3( 0.0 ), vec3( uLiftRange ), col ) );

  // Highlight shoulder. Everything above the knee is compressed into a soft
  // asymptote before ACES sees it, which keeps the gradient across a bright
  // curved surface (the hard hat) instead of letting it clip to a flat white
  // disc that bloom then wraps in a halo.
  vec3 over = max( col - uKnee, 0.0 );
  col = min( col, uKnee ) + over / ( 1.0 + over / uShoulder );

  // Impact punch — a brief exposure/chroma lift on hits. Tiny, but it is the
  // difference between a hit that lands and a hit that happens.
  col *= 1.0 + uPunch * 0.35;

  // --- display ---------------------------------------------------------------
  col = acesFilmic( col, uExposure );
  col = linearToSRGB( col );

  // Vignette in display space, aspect-corrected so it stays circular on ultrawide.
  float v = length( vec2( c.x * uAspect, c.y ) );
  float vig = smoothstep( uVignetteSoft, uVignetteSoft * 0.35, v );
  col *= mix( 1.0 - uVignette, 1.0, vig );

  // Film grain, weighted towards the midtones. Uniform grain reads as sensor
  // noise in the blacks and dirt in the highlights; both look cheap.
  float g = grainHash( gl_FragCoord.xy, fract( uTime * 11.0 ) ) - 0.5;
  float d = dot( col, LUMA );
  col += g * uGrain * ( 0.35 + 1.3 * d * ( 1.0 - d ) );

  gl_FragColor = vec4( col, 1.0 );
}
`;

/** Shader description consumed by ShaderPass. Values come from look.js. */
export const GradeShader = {
  name: 'GradeShader',
  defines: { USE_ABERRATION: '' },
  uniforms: {
    tDiffuse: { value: null },
    uTexel: { value: new THREE.Vector2(1 / 1920, 1 / 1080) },
    uAspect: { value: 16 / 9 },
    uTime: { value: 0 },
    uExposure: { value: GRADE.exposure },
    uSaturation: { value: GRADE.saturation },
    uContrast: { value: GRADE.contrast },
    uShadowTint: { value: new THREE.Color(GRADE.shadowTint) },
    uHighlightTint: { value: new THREE.Color(GRADE.highlightTint) },
    uSplit: { value: GRADE.split },
    uLift: { value: GRADE.lift },
    uLiftRange: { value: GRADE.liftRange },
    uKnee: { value: GRADE.knee },
    uShoulder: { value: GRADE.shoulder },
    uVignette: { value: GRADE.vignette },
    uVignetteSoft: { value: GRADE.vignetteSoft },
    uAberration: { value: GRADE.aberration },
    uGrain: { value: GRADE.grain },
    uPunch: { value: 0 },
    tAO: { value: null },
    uAO: { value: AO.intensity },
    uAOTint: { value: unitLuma(AO.tint) },
    uAOTintAmount: { value: AO.tintAmount },
    uAOHot: { value: new THREE.Vector2(AO.hotLo, AO.hotHi) },
    uAODebug: { value: 0 },
  },
  vertexShader: FULLSCREEN_VERT,
  fragmentShader: FRAG,
};
