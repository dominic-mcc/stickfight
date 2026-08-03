import * as THREE from 'three';

/**
 * Shared wind. One uniform block drives every piece of vegetation and cloth in
 * the arena, so the grass, the weeds and the banners all lean in the same
 * direction at the same moment — which is the entire reason moving foliage
 * looks alive instead of looking like a bug.
 */
export function createWindUniforms() {
  return {
    uTime: { value: 0 },
    uWindDir: { value: new THREE.Vector2(0.88, 0.47).normalize() },
    uWindStrength: { value: 1.0 },
  };
}

const HEAD = /* glsl */`
uniform float uTime;
uniform vec2 uWindDir;
uniform float uWindStrength;
uniform float uWindHeight;
uniform float uWindAmp;
uniform float uWindSpeed;
attribute float aPhase;
attribute float aStiff;
`;

const BODY = /* glsl */`
vec3 transformed = vec3( position );
{
  // Bend weight is quadratic in height: the base stays planted in the ground
  // and only the tip whips. A linear falloff slides the whole blade sideways
  // and instantly reads as a sampling error rather than as wind.
  float wh = clamp( abs( position.y ) / uWindHeight, 0.0, 1.0 );
  float bend = wh * wh;

  float t = uTime * uWindSpeed + aPhase;
  // Two incommensurate rates — a fast flutter riding a slow gust — so the field
  // never visibly loops, plus a gust envelope that travels across the arena.
  float flutter = sin( t ) * 0.55 + sin( t * 1.73 + aPhase * 2.1 ) * 0.25;
  float gust = 0.5 + 0.5 * sin( uTime * 0.37 + aPhase * 0.13 );
  float amp = uWindAmp * uWindStrength * aStiff * bend * ( flutter * ( 0.45 + gust ) );

  transformed.xz += uWindDir * amp;
  // Pull down as it leans: keeps arc length roughly constant so bending doesn't
  // visibly stretch the blade.
  transformed.y -= abs( amp ) * 0.4 * wh * sign( position.y + 0.0001 );
}
`;

/**
 * Patch a material from the shared render pipeline so instanced geometry bends
 * in the wind. Chains onto whatever `onBeforeCompile` the renderer already
 * installed (rim light, toon banding) instead of replacing it.
 *
 * `height` is the geometry's full extent along Y — the shader normalises by it,
 * so grass and a 2m banner can share this code.
 */
export function applyWind(material, uniforms, { height = 1, amp = 0.22, speed = 1.9, key = 'wind' } = {}) {
  const prevCompile = material.onBeforeCompile;
  const prevKey = material.customProgramCacheKey;

  const local = {
    uWindHeight: { value: height },
    uWindAmp: { value: amp },
    uWindSpeed: { value: speed },
  };

  material.onBeforeCompile = function (shader, renderer) {
    prevCompile?.call(this, shader, renderer);
    // A ShaderMaterial from elsewhere won't contain these chunks; bail rather
    // than corrupt someone else's shader.
    if (!shader.vertexShader.includes('#include <begin_vertex>')) return;

    shader.uniforms.uTime = uniforms.uTime;
    shader.uniforms.uWindDir = uniforms.uWindDir;
    shader.uniforms.uWindStrength = uniforms.uWindStrength;
    shader.uniforms.uWindHeight = local.uWindHeight;
    shader.uniforms.uWindAmp = local.uWindAmp;
    shader.uniforms.uWindSpeed = local.uWindSpeed;

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${HEAD}`)
      .replace('#include <begin_vertex>', BODY);
  };

  // Without a distinct cache key this variant would share a compiled program
  // with any unpatched material that happens to have identical parameters.
  material.customProgramCacheKey = function () {
    return `${prevKey ? prevKey.call(this) : ''}|${key}`;
  };
  material.needsUpdate = true;
  material.userData.windLocal = local;
  return material;
}

/**
 * Per-instance wind attributes. `aPhase` decorrelates neighbours (without it the
 * whole field pulses as one object), `aStiff` varies how much each instance
 * gives — small weeds thrash, thick tufts barely move.
 */
export function addWindAttributes(geometry, count, rng, stiffRange = [0.6, 1.35]) {
  const phase = new Float32Array(count);
  const stiff = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    phase[i] = rng.range(0, Math.PI * 2) * 3.7;
    stiff[i] = rng.range(stiffRange[0], stiffRange[1]);
  }
  geometry.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phase, 1));
  geometry.setAttribute('aStiff', new THREE.InstancedBufferAttribute(stiff, 1));
  return geometry;
}
