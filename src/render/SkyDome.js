import * as THREE from 'three';
import { NOISE } from './glsl.js';
import { SKY, SUN_DIR } from './look.js';

/**
 * Stylized sky: a gradient dome with a sun disc, warm horizon scatter, drifting
 * cloud banks and a warm ground haze below the horizon.
 *
 * It is not just decoration — the same shader is rendered into a PMREM cube to
 * become the scene's environment map, so the sky you see is literally the light
 * that bounces off every surface. Changing the palette here re-lights the game.
 */

const SKY_VERT = /* glsl */`
varying vec3 vDir;
void main() {
  // The dome is a unit-ish sphere centred on the camera, so the local vertex
  // direction *is* the view ray. No matrix work, no parallax.
  vDir = normalize( position );
  gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
}
`;

const SKY_FRAG = /* glsl */`
uniform vec3  uTop;
uniform vec3  uMid;
uniform vec3  uHorizon;
uniform vec3  uGround;
uniform vec3  uSunColor;
uniform vec3  uSunDir;
uniform vec3  uCloudLit;
uniform vec3  uCloudShadow;
uniform float uSunIntensity;
uniform float uSunSize;
uniform float uCloudAmount;
uniform float uTime;
varying vec3 vDir;

${NOISE}

void main() {
  vec3 dir = normalize( vDir );
  float h = dir.y;

  // THREE-STOP gradient: warm horizon -> pale sky blue -> rich zenith.
  //
  // Two stops does not work here. Interpolating directly from a warm horizon to
  // a saturated blue zenith walks the ramp straight through the middle of the
  // colour wheel, and the whole upper half of the frame comes out grey-lavender
  // mud — complementary colours cancel. Routing through a light, low-chroma
  // blue keeps every step on a plausible atmospheric path, so the sky reads
  // deep at the top and warm at the horizon with nothing dead in between.
  float t = clamp( h, 0.0, 1.0 );
  // The gameplay camera is low and mostly level, so essentially all the sky the
  // player ever sees lives between 0 and ~0.35 elevation. The zenith blend has
  // to start almost immediately or the rich colour sits permanently above the
  // top of the screen and the visible sky is a flat pale band.
  vec3 sky = mix( uHorizon, uMid, smoothstep( 0.0, 0.16, t ) );
  sky = mix( sky, uTop, smoothstep( 0.05, 0.55, t ) );
  vec3 ground = mix( uHorizon, uGround, pow( clamp( -h, 0.0, 1.0 ), 0.45 ) );
  vec3 col = mix( sky, ground, step( h, 0.0 ) );

  float sd = max( dot( dir, uSunDir ), 0.0 );

  // Clouds: a dome projection rather than a true plane. Dividing by (h + 0.55)
  // instead of h keeps the perspective squash but bounds the UV derivative, so
  // the deck never aliases into stripes at grazing angles the way a real
  // 1/h plane projection does.
  vec2 cuv = dir.xz / ( h + 0.55 );
  float drift = uTime * 0.006;
  float n = fbm( cuv * 1.7 + vec2( drift, drift * 0.35 ) );
  n = mix( n, fbm( cuv * 4.3 - vec2( drift * 1.7, drift ) ), 0.35 );
  float cov = smoothstep( 0.62 - uCloudAmount * 0.30, 0.80, n );
  // The gameplay camera sits low, so the useful sky is roughly 5-45 degrees of
  // elevation: fade the deck in early or every cloud hides above the top of
  // the screen, but not so early that it crosses the horizon line.
  cov *= smoothstep( 0.02, 0.16, h );
  cov *= smoothstep( 0.98, 0.55, h );           // thin out straight overhead

  // Light the cloud from the sun's side so the deck has a readable form.
  float lit = smoothstep( -0.15, 0.85, dot( normalize( vec3( dir.x, 0.4, dir.z ) ), uSunDir ) );
  vec3 cloud = mix( uCloudShadow, uCloudLit, lit );
  cloud += uSunColor * pow( lit, 6.0 ) * 0.16;  // silver lining on the sun edge
  // Never fully opaque: a hint of sky through the deck keeps it feeling like
  // atmosphere rather than a texture pasted over the dome.
  col = mix( col, cloud, cov * 0.88 );

  // Sun: a hot core above 1.0 so the bloom pass has something to chew on, plus
  // two scatter lobes. Both lobes are kept tight on purpose — a wide lobe plus
  // UnrealBloom's 5-mip spread turns the entire upper half of the frame white.
  float disc = smoothstep( 1.0 - uSunSize, 1.0 - uSunSize * 0.25, sd );
  col += uSunColor * disc * uSunIntensity;
  col += uSunColor * pow( sd, 48.0 ) * 0.60;
  col += uSunColor * pow( sd, 9.0 ) * 0.07;

  // Warm band hugging the horizon, strongest towards the sun. Kept tight (the
  // 13.0 falloff) — spread any wider and the whole sky goes milky.
  float haze = exp( -abs( h ) * 13.0 );
  col += mix( uHorizon, uSunColor, 0.55 ) * haze * 0.22 * ( 0.35 + 0.65 * sd * sd );

  // Ordered-noise dither: a full-screen gradient in 8-bit output rings visibly.
  col += ( hash21( gl_FragCoord.xy ) - 0.5 ) * 0.003;

  gl_FragColor = vec4( max( col, 0.0 ), 1.0 );
}
`;

/**
 * Palette lives in look.js — this is the whole art direction in one place, and
 * because the same shader is baked into the PMREM probe, editing it re-lights
 * every surface in the game.
 *
 * The horizon is WARM. It used to be `#8fd7e8`, a saturated cyan, and since the
 * horizon band dominates the irradiance reaching an up-facing normal, every
 * light-albedo surface in the arena — flagstones, grass, the hard hat — picked
 * up that cyan and the world read as night. A warm sand horizon against a rich
 * blue zenith gives the same sky-vs-ground contrast without poisoning the floor.
 */
export const SKY_PRESET = { ...SKY, sunDir: SUN_DIR };

export class SkyDome {
  constructor(preset = SKY_PRESET) {
    this.uniforms = {
      uTop: { value: new THREE.Color(preset.top) },
      uMid: { value: new THREE.Color(preset.mid) },
      uHorizon: { value: new THREE.Color(preset.horizon) },
      uGround: { value: new THREE.Color(preset.ground) },
      uSunColor: { value: new THREE.Color(preset.sun) },
      uCloudLit: { value: new THREE.Color(preset.cloudLit) },
      uCloudShadow: { value: new THREE.Color(preset.cloudShadow) },
      uSunDir: {
        value: new THREE.Vector3(
          preset.sunDir?.x ?? SUN_DIR.x,
          preset.sunDir?.y ?? SUN_DIR.y,
          preset.sunDir?.z ?? SUN_DIR.z
        ).normalize(),
      },
      uSunIntensity: { value: preset.sunIntensity },
      uSunSize: { value: preset.sunSize },
      uCloudAmount: { value: preset.cloudAmount },
      uTime: { value: 0 },
    };

    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      side: THREE.BackSide,
      depthWrite: false,
      // Depth test stays on but nothing writes depth, and renderOrder puts the
      // dome first — so it costs one untested fullscreen fill and never occludes.
      depthTest: true,
      fog: false,
      name: 'sky',
    });

    // A coarse dome is fine: all the detail lives in the fragment shader, so
    // extra segments would buy nothing but triangles.
    this.geometry = new THREE.SphereGeometry(1, 32, 20);

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.scale.setScalar(240);
    this.mesh.renderOrder = -1000;
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = true;
    this.mesh.name = 'skyDome';
  }

  /** World-space direction towards the sun; the key light aligns to this. */
  get sunDir() { return this.uniforms.uSunDir.value; }

  /** Horizon colour, used for fog so distance blends into the sky, not into grey. */
  get horizonColor() { return this.uniforms.uHorizon.value; }

  /** Keep the dome centred on the camera so it can never be walked out of. */
  follow(camera) {
    this.mesh.position.copy(camera.position);
  }

  setTime(t) {
    this.uniforms.uTime.value = t;
  }

  /**
   * Bake the sky into a PMREM environment map. This is why there is no HDR
   * download: a 32-triangle dome rendered into a prefiltered cube gives correct
   * sky/ground irradiance and usable roughness mips for a few ms at boot.
   */
  buildEnvironment(renderer) {
    const pmrem = new THREE.PMREMGenerator(renderer);
    const scene = new THREE.Scene();
    const probe = new THREE.Mesh(this.geometry, this.material);
    probe.scale.setScalar(100);
    probe.frustumCulled = false;
    scene.add(probe);

    const rt = pmrem.fromScene(scene, 0.03, 0.5, 400);

    scene.remove(probe);
    pmrem.dispose();
    return rt;
  }

  dispose() {
    this.geometry.dispose();
    this.material.dispose();
  }
}
