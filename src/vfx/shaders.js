/**
 * Every VFX shader in one place.
 *
 * The important design decision lives in PARTICLE_VERT: particle motion is
 * *analytic*, not simulated. A particle's whole life — ballistic path with
 * linear drag, size curve, spin, fade — is a closed-form function of
 * `uTime - birth`, so the CPU touches an instance exactly once (at spawn) and
 * never again. That is what lets a 1500-spark field cost one uniform write per
 * frame instead of 1500 attribute updates, and it is why nothing here allocates.
 *
 * These are unlit additive/alpha effects, so they deliberately do not go through
 * render.makeMaterial() — that builds the lit stylized surface model. What they
 * do honour from ARCHITECTURE §5 is toneMapped = false plus depthWrite = false,
 * set on the materials that use them.
 */

/* ------------------------------------------------------------------------- */
/* Analytic instanced particles                                              */
/* ------------------------------------------------------------------------- */

export const PARTICLE_VERT = /* glsl */ `
attribute vec4 aP0Birth;    // xyz spawn position (world), w birth time
attribute vec4 aV0Life;     // xyz initial velocity,      w lifetime
attribute vec4 aAccDrag;    // xyz constant acceleration,  w linear drag coefficient
attribute vec4 aColorAlpha;
attribute vec4 aSizeRot;    // size@t0, size@t1, angle0, angular velocity
#ifdef USE_ATLAS
attribute vec4 aUvRect;     // uv offset.xy, uv scale.xy
#endif
#if defined( MODE_AXIS ) || defined( MODE_PLANE )
attribute vec4 aOrient;     // xyz axis / plane normal, w aspect
#endif

uniform float uTime;
uniform float uFadeIn;      // fraction of life spent fading up
uniform float uFadeOut;     // fraction of life at which fade-down begins
uniform float uStretch;     // metres of trail per m/s, velocity-stretch mode only
uniform float uStretchMax;  // hard ceiling on half-streak length, in metres
#ifdef COLOR_TAIL
uniform vec3 uTail;         // multiplier the colour decays towards at t = 1
uniform float uTailPow;
#endif

varying vec2 vUv;
varying vec4 vColor;

void main() {
  vUv = vec2( 0.0 );
  vColor = vec4( 0.0 );

  float age = uTime - aP0Birth.w;
  float t = age / aV0Life.w;

  // Unborn or expired instances are pushed behind the far plane. Cheaper than
  // compacting the buffer, and it keeps spawn O(1).
  if ( age < 0.0 || t >= 1.0 ) {
    gl_Position = vec4( 0.0, 0.0, 2.0, 1.0 );
    return;
  }

  #ifdef USE_ATLAS
    vUv = aUvRect.xy + ( position.xy + 0.5 ) * aUvRect.zw;
  #else
    vUv = position.xy + 0.5;
  #endif

  // Closed-form integration of  v' = -k v + a.  The exp() branch is the exact
  // solution; the k->0 limit degenerates to plain ballistics without a divide
  // by zero.
  float k = aAccDrag.w;
  float decay = exp( -k * age );
  float damped = ( k > 1e-4 ) ? ( 1.0 - decay ) / k : age;
  vec3 wpos = aP0Birth.xyz + aV0Life.xyz * damped + aAccDrag.xyz * ( 0.5 * age * age );
  vec3 wvel = aV0Life.xyz * decay + aAccDrag.xyz * age;

  float ts = t;
  #ifdef SIZE_EASE_OUT
    ts = 1.0 - pow( 1.0 - t, 2.4 );          // shockwaves decelerate hard
  #endif
  #ifdef SIZE_POP
    ts = 1.0 - pow( 1.0 - t, 6.0 );          // flash: almost all growth in frame one
  #endif
  #ifdef SIZE_SWELL
    ts = smoothstep( 0.0, 1.0, t );          // dust: lazy, symmetric bloom
  #endif
  float size = mix( aSizeRot.x, aSizeRot.y, ts );

  float alpha = aColorAlpha.a
    * smoothstep( 0.0, max( uFadeIn, 1e-4 ), t )
    * ( 1.0 - smoothstep( uFadeOut, 1.0, t ) );

  vec3 rgb = aColorAlpha.rgb;
  #ifdef COLOR_TAIL
    // Sparks are white-hot for the first few frames and cool to ember. Doing it
    // here rather than at spawn is what lets one draw call show a whole
    // temperature range at once — the read that separates sparks from confetti.
    rgb *= mix( vec3( 1.0 ), uTail, pow( t, uTailPow ) );
  #endif
  vColor = vec4( rgb, alpha );

  float ang = aSizeRot.z + aSizeRot.w * age;
  float ca = cos( ang );
  float sa = sin( ang );

  #ifdef MODE_PLANE

    // World-space quad lying in the plane defined by aOrient.xyz. Used for
    // shockwave rings, which must hug the surface they were born on.
    vec3 n = normalize( aOrient.xyz );
    vec3 ref = abs( n.y ) > 0.95 ? vec3( 1.0, 0.0, 0.0 ) : vec3( 0.0, 1.0, 0.0 );
    vec3 tx = normalize( cross( ref, n ) );
    vec3 ty = cross( n, tx );
    vec3 ax = tx * ca + ty * sa;
    vec3 ay = ty * ca - tx * sa;
    vec3 p = wpos + ( ax * position.x + ay * position.y * aOrient.w ) * size;
    gl_Position = projectionMatrix * modelViewMatrix * vec4( p, 1.0 );

  #else

    vec4 mv = modelViewMatrix * vec4( wpos, 1.0 );

    #if defined( MODE_STRETCH ) || defined( MODE_AXIS )

      // Camera-facing quad whose long axis follows a world direction. Projecting
      // the direction into view space *without* renormalizing is deliberate: a
      // spark flying at the camera foreshortens to a dot instead of staying a
      // full-length streak, which is what sells the depth.
      #ifdef MODE_STRETCH
        vec3 axisW = wvel;
        float aspect = 1.0;
      #else
        vec3 axisW = aOrient.xyz;
        float aspect = aOrient.w;
      #endif

      vec3 axisV = ( modelViewMatrix * vec4( axisW, 0.0 ) ).xyz;
      vec2 d = axisV.xy;
      float dl = length( d );
      vec2 dir = dl > 1e-4 ? d / dl : vec2( 0.0, 1.0 );
      vec2 perp = vec2( -dir.y, dir.x );

      #ifdef MODE_STRETCH
        // aSizeRot.w is the angular velocity slot, which stretch mode never
        // reads — so it doubles as a per-particle streak multiplier. That is how
        // one field can hold both a dense slow core and a handful of long hero
        // streaks without a second draw call.
        //
        // The ceiling is not optional. Stretch is proportional to view-space
        // speed, and a 35 m/s spark uncapped draws a six-metre line across the
        // whole frame — which stops reading as a spark and starts reading as
        // anamorphic lens flare.
        float halfLen = size * 0.5 + min( uStretch * dl * ( 1.0 + aSizeRot.w ), uStretchMax );
      #else
        float halfLen = size * 0.5 * aspect * max( dl, 0.34 );
      #endif

      mv.xy += dir * ( position.y * 2.0 * halfLen ) + perp * ( position.x * size );

    #else

      // Plain camera-facing billboard with spin.
      vec2 q = position.xy * size;
      mv.xy += vec2( q.x * ca - q.y * sa, q.x * sa + q.y * ca );

    #endif

    gl_Position = projectionMatrix * mv;

  #endif
}
`;

export const PARTICLE_FRAG = /* glsl */ `
uniform sampler2D uMap;
uniform float uIntensity;

varying vec2 vUv;
varying vec4 vColor;

void main() {
  vec4 tex = texture2D( uMap, vUv );
  float a = tex.a * vColor.a;
  if ( a < 0.003 ) discard;
  gl_FragColor = vec4( vColor.rgb * tex.rgb * uIntensity, a );
  #include <colorspace_fragment>
}
`;

/* ------------------------------------------------------------------------- */
/* CPU-driven sprites (gibs, words, decals, indicators)                      */
/* ------------------------------------------------------------------------- */

export const SPRITE_VERT = /* glsl */ `
attribute vec3 aOffset;
attribute vec4 aSizeRot;    // half-extent x, half-extent y, angle, unused
attribute vec4 aUvRect;
attribute vec4 aColorAlpha;

varying vec2 vUv;
varying vec4 vColor;

void main() {
  vUv = aUvRect.xy + ( position.xy + 0.5 ) * aUvRect.zw;
  vColor = aColorAlpha;

  if ( aColorAlpha.a <= 0.0 ) {
    gl_Position = vec4( 0.0, 0.0, 2.0, 1.0 );
    return;
  }

  float ca = cos( aSizeRot.z );
  float sa = sin( aSizeRot.z );
  vec2 q = vec2( position.x * aSizeRot.x, position.y * aSizeRot.y );
  vec2 r = vec2( q.x * ca - q.y * sa, q.x * sa + q.y * ca );

  #ifdef GROUND_PLANE
    // Local +Y maps to world +Z, so a yaw of atan2(-dx, dz) points the sprite
    // at (dx, dz). Decals and damage arcs both rely on that.
    vec3 p = aOffset + vec3( r.x, 0.0, r.y );
    gl_Position = projectionMatrix * modelViewMatrix * vec4( p, 1.0 );
  #else
    vec4 mv = modelViewMatrix * vec4( aOffset, 1.0 );
    mv.xy += r;
    gl_Position = projectionMatrix * mv;
  #endif
}
`;

/* ------------------------------------------------------------------------- */
/* Swing ribbon                                                              */
/* ------------------------------------------------------------------------- */

export const TRAIL_VERT = /* glsl */ `
attribute vec2 aUv;      // x = age along the ribbon (0 newest), y = 0 grip .. 1 tip
attribute float aAlpha;

varying vec2 vUv;
varying float vAlpha;

void main() {
  vUv = aUv;
  vAlpha = aAlpha;
  gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
}
`;

export const TRAIL_FRAG = /* glsl */ `
uniform vec3 uColorA;   // trailing edge, saturated ember
uniform vec3 uColorB;   // leading edge, hot
uniform vec3 uColorLead;
uniform float uIntensity;

varying vec2 vUv;
varying float vAlpha;

void main() {
  // vUv.x = age along the ribbon (0 = newest), vUv.y = 0 grip .. 1 tip.
  float age = vUv.x;
  float span = vUv.y;

  // Energy concentrates at the tip edge: the grip end is where the stick is
  // slowest, so it barely registers. The exponent is gentler than a pure
  // pow(y,2.6) so the ribbon keeps a visible body instead of collapsing to a
  // hairline the moment the backdrop gets bright.
  float tipHot = pow( span, 1.5 );
  float gripFade = smoothstep( 0.0, 0.26, span );

  // Three separable pieces, and the whole read depends on keeping them separate:
  //
  //  lead  — a razor line on the newest sample. This is *the cut*. Without it
  //          the ribbon is a smear; with it the eye reads an edge slicing air.
  //  core  — a hot band hugging the outer (tip) edge along the whole ribbon,
  //          which is what makes the arc legible as a single swept shape.
  //  body  — the faint interior wash that gives the arc volume.
  float lead = exp( -age * 13.0 );
  float core = smoothstep( 0.42, 1.0, span ) * pow( 1.0 - age, 1.35 );
  float body = pow( 1.0 - age, 1.9 );

  // Fine striations across the ribbon: real motion blur is never a flat wash,
  // and this is what stops a 2m additive quad reading as coloured plastic.
  float striate = 0.82 + 0.18 * sin( span * 34.0 + age * 9.0 );

  // A dark-ish notch just inside the leading edge. Counter-intuitive on an
  // additive material — you cannot subtract — so it is done by *withholding*
  // brightness in a narrow band, which gives the hot edge something to be hot
  // against. Without it the ribbon is a single monotonic ramp and the eye reads
  // "glow", not "edge".
  //
  // NOTE: squared by multiplication, never by pow(). GLSL leaves pow(x, y)
  // undefined for x < 0, and this expression is negative for every fragment
  // inboard of span 0.72 — i.e. most of the ribbon. On the ANGLE/Metal backend
  // that produced NaN, the NaN landed in the HDR target, and the bloom pass's
  // separable blur then smeared it across the entire frame, which tone mapped
  // to solid black. One undefined call in one fragment shader turned the whole
  // screen off for the duration of every swing.
  float k = ( span - 0.72 ) / 0.11;
  float notch = 1.0 - 0.45 * exp( -k * k ) * ( 1.0 - age );

  vec3 col = mix( uColorA, uColorB, tipHot );
  col = mix( col, uColorA, age * 0.55 );             // cools to embers as it ages
  col *= ( 0.55 + 1.25 * tipHot );
  col += uColorLead * ( lead * 1.7 + core * 0.45 );

  // The coefficients here have to leave headroom. An earlier set summed to over
  // 3.0 at the tip, so after the min() *every* fragment of the ribbon sat at
  // alpha 1 — the arc had no internal gradient at all and bloom turned the whole
  // sweep into one featureless white ball hanging off the character.
  //
  // These are the second pass at that. The previous values still summed to ~1.4
  // along the newest sample (lead 0.80 + core 0.34 + body 0.35), which clamps —
  // so the entire leading edge, across its full width, was flat opaque white.
  // Captured at the exact frame a heavy swing's tip crosses 20 m/s, that is a
  // solid cone with the character somewhere inside it. Only the razor edge may
  // saturate; the body has to stay translucent or there is no ribbon, just
  // light.
  float a = vAlpha * gripFade * striate * notch *
    ( body * ( 0.07 + 0.20 * tipHot ) + core * 0.26 + lead * 0.55 );
  a = min( a, 1.0 );

  // Inverted test on purpose: a < 0.004 is FALSE for NaN, so the usual form
  // lets a NaN fragment through. This material is additive and feeds the HDR
  // target that bloom blurs, so a single NaN fragment is not a local glitch —
  // the blur kernel spreads it over the whole render target and the grade
  // resolves the lot to black. One bad fragment turns the screen off.
  if ( !( a >= 0.004 ) ) discard;

  // Same reasoning for the colour: clamp rather than trust the arithmetic. The
  // ceiling is far above the bloom threshold, so nothing legitimate is lost.
  vec3 outCol = clamp( col * uIntensity, 0.0, 64.0 );
  gl_FragColor = vec4( outCol, a );
  #include <colorspace_fragment>
}
`;

/* ------------------------------------------------------------------------- */
/* Screen-space speed lines                                                  */
/* ------------------------------------------------------------------------- */

export const SPEEDLINE_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
}
`;

export const SPEEDLINE_FRAG = /* glsl */ `
uniform float uTime;
uniform float uIntensity;
uniform float uAspect;
uniform vec3 uColor;

varying vec2 vUv;

float hash11( float n ) { return fract( sin( n * 127.1 ) * 43758.5453123 ); }

/**
 * Radial motion streaks pinned to the frame edge.
 *
 * The previous version drew 52 spokes with a smoothstep(0.93, 1.0) across
 * the spoke — an angular hairline, so on a 2400px capture every streak was a
 * one-pixel line running from the edge of the frame almost to the centre. On a
 * dark backdrop that passed for motion. On the sunlit arena it read as **hair
 * and scratches on the lens**: dead straight, uniform width, no taper, no
 * softness, dozens of them at once.
 *
 * Three things fix it and all three matter:
 *  - **Gaussian across the spoke, not smoothstep.** No hard edge at any width.
 *  - **A finite streak, not a ray.** Each spoke has its own start and length and
 *    fades at both ends, so it reads as a dash of motion blur that entered the
 *    frame and will leave it, rather than a spoke of a wheel centred on you.
 *  - **Width grows with radius.** A streak that is thin near the centre and fat
 *    at the corner has direction; a constant-width one is a wire.
 */
void main() {
  if ( uIntensity <= 0.001 ) discard;

  // r == 1 at the top and bottom edges, ~1.9 in the corners.
  vec2 p = ( vUv - 0.5 ) * vec2( uAspect, 1.0 ) * 2.0;
  float r = length( p );
  float a = atan( p.y, p.x ) / 6.2831853 + 0.5;

  // Far fewer, far fatter. 52 hairlines is noise; 26 tapered streaks is speed.
  const float SPOKES = 26.0;
  float cell = floor( a * SPOKES );
  float f = fract( a * SPOKES ) - 0.5;

  float seed = hash11( cell );
  float seed2 = hash11( cell + 31.7 );
  float seed3 = hash11( cell + 77.3 );

  // Angular half-width, widening with radius so the streak is a wedge. The
  // /max(r,..) keeps the *screen-space* width roughly constant-to-growing
  // instead of exploding at the corners.
  float wide = mix( 0.085, 0.20, seed ) * ( 0.45 + 0.55 * r );
  float d = f / wide;
  float line = exp( -d * d * 2.6 );

  // Each streak travels outward on its own clock and has its own extent, so the
  // ring never pulses in lockstep.
  float travel = fract( seed2 + uTime * ( 1.15 + seed * 1.7 ) );
  float inner = mix( 0.66, 0.98, seed3 ) + travel * 0.34;
  float len = mix( 0.34, 0.72, seed );
  // Soft head, softer tail: the streak fades in as it enters and out as it goes.
  float body = smoothstep( inner, inner + len * 0.32, r )
             * ( 1.0 - smoothstep( inner + len * 0.55, inner + len, r ) );

  // Nothing may touch the middle of the frame. The fight lives there.
  float clearCentre = smoothstep( 0.52, 0.86, r );

  // Fewer streaks at low intensity: the effect thins out instead of dimming out,
  // which stays legible against a bright scene.
  float present = step( seed3, uIntensity * 1.25 );

  float alpha = line * body * clearCentre * present * uIntensity * 0.34;
  if ( alpha < 0.004 ) discard;

  // Slight brightening along the streak's spine keeps it from being a flat wash
  // of one colour when several overlap in a corner.
  vec3 col = uColor * ( 0.82 + 0.5 * line );
  gl_FragColor = vec4( col * alpha * 1.35, alpha );
  #include <colorspace_fragment>
}
`;
