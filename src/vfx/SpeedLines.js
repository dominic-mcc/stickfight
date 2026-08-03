import * as THREE from 'three';
import { SPEEDLINE_VERT, SPEEDLINE_FRAG } from './shaders.js';
import { VFX } from './vfxConfig.js';

const _pos = new THREE.Vector3();
const _dir = new THREE.Vector3();

/**
 * Radial streaks that rush in from the edges on heavy hits and dodges.
 *
 * It is a quad parked just in front of the camera rather than a post-process
 * pass, for a boring but decisive reason: only `src/render/` may touch the post
 * stack, and a camera-locked quad in the scene gets picked up by the existing
 * bloom for free.
 *
 * The intensity envelope is attack-then-decay, not a linear fade: the streaks
 * have to arrive faster than they leave or the cue lands after the punch.
 */
export class SpeedLines {
  constructor(scene) {
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uIntensity: { value: 0 },
        uAspect: { value: 1.777 },
        uColor: { value: new THREE.Color(VFX.palette.speedWarm) },
      },
      vertexShader: SPEEDLINE_VERT,
      fragmentShader: SPEEDLINE_FRAG,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.material);
    this.mesh.name = 'vfx:speedLines';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 40;
    this.mesh.visible = false;
    scene.add(this.mesh);

    this.warm = new THREE.Color(VFX.palette.speedWarm);
    this.cool = new THREE.Color(VFX.palette.speedCool);

    this.level = 0;
    this.target = 0;
    this.hold = 0;
  }

  /** @param {number} amount 0..1  @param {number} duration seconds of hold */
  pulse(amount, duration = 0.14, cool = false) {
    this.target = Math.max(this.target, Math.min(1, amount));
    this.hold = Math.max(this.hold, duration);
    this.material.uniforms.uColor.value.copy(cool ? this.cool : this.warm);
  }

  update(dt, now, camera) {
    if (this.hold > 0) {
      this.hold -= dt;
      // Snap up in ~40ms, ease down over ~350ms.
      this.level += (this.target - this.level) * Math.min(1, dt * 26);
    } else {
      this.target = 0;
      this.level += (0 - this.level) * Math.min(1, dt * 7.5);
      if (this.level < 0.004) this.level = 0;
    }

    this.material.uniforms.uIntensity.value = this.level;
    this.material.uniforms.uTime.value = now;

    if (this.level <= 0) { this.mesh.visible = false; return; }
    this.mesh.visible = true;

    // Park the quad one unit in front of the camera and size it to exactly fill
    // the frustum there, so the effect is resolution- and FOV-independent.
    const dist = Math.max(camera.near * 2.5, 0.32);
    camera.getWorldPosition(_pos);
    camera.getWorldDirection(_dir);
    this.mesh.position.copy(_pos).addScaledVector(_dir, dist);
    this.mesh.quaternion.copy(camera.quaternion);

    const h = 2 * Math.tan((camera.fov * Math.PI) / 360) * dist;
    this.mesh.scale.set(h * camera.aspect * 1.02, h * 1.02, 1);
    this.mesh.updateMatrix();
    this.mesh.updateMatrixWorld(true);

    this.material.uniforms.uAspect.value = camera.aspect;
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.mesh.parent?.remove(this.mesh);
  }
}
