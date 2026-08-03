import * as THREE from 'three';
import { monumentGeo } from './geometry.js';

/**
 * The arena's focal object.
 *
 * Everything tall in this arena used to sit on the wall line — the two arches,
 * the standing stones, the torches — which meant the middle distance, the band
 * the camera looks through for the entire game, contained nothing but barrels.
 * A fighting pit needs one thing worth framing against, and the frame had none.
 *
 * So: a colossal ruined effigy of a stick figure holding a stick aloft, on a
 * stepped plinth, standing inside the ring at about half the arena radius. It
 * is the tallest thing in the world, it breaks the skyline where the wall is
 * lowest, and it pays off the joke the banners have been telling on their own.
 *
 * Placement is deliberate and not random:
 *  - `ANGLE` puts it in the -Z half, which is where the player faces from spawn
 *    and therefore where the default camera looks. A focal object that is only
 *    ever behind you is not a focal object.
 *  - `RADIUS` is far enough out that it never crowds the fight (props start at
 *    5.4m, the paved centre ends at 2.75m) and near enough that it reads as
 *    being *in* the arena rather than as more wall furniture.
 *
 * One draw call, ~430 triangles.
 */
const RADIUS = 10.4;
const ANGLE = -1.115;          // ≈ (+4.6, -9.3): forward and to the right

export class Monument {
  constructor({ terrain, rng }) {
    this.terrain = terrain;
    this.rng = rng;
    this.colliders = [];
    this.occluders = [];
    this.disposables = [];
  }

  build({ makeMat, stoneTex }) {
    const rng = this.rng;
    const geo = monumentGeo(rng);
    this.disposables.push(geo);

    // Its own material, not the wall's. The monument is dressed sandstone among
    // found granite: sharing the ring's cold stone would sink it straight back
    // into the boundary it is supposed to stand clear of. One extra draw call
    // buys the separation.
    const mat = makeMat({
      color: '#ffffff', roughness: 0.94, metalness: 0.0,
      rim: 0.55, rimColor: '#ffe0b0', band: 0.3,
    });
    mat.vertexColors = true;
    if (stoneTex) mat.map = stoneTex;
    mat.needsUpdate = true;
    this.disposables.push(mat);

    const x = Math.cos(ANGLE) * RADIUS;
    const z = Math.sin(ANGLE) * RADIUS;
    // Facing the middle, then turned a few degrees off it. A monument squared
    // exactly to the centre of a circle reads as a level editor gizmo.
    const yaw = Math.atan2(-x, -z) + 0.34;
    const y = this.terrain.heightAt(x, z) - 0.18;   // plinth settled into the dirt

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'arenaMonument';
    mesh.position.set(x, y, z);
    mesh.rotation.y = yaw;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    this.mesh = mesh;

    this.pos = new THREE.Vector3(x, y, z);
    this.height = geo.userData.height ?? 7;

    // The plinth is 3m square; a 1.7m circle keeps you off the steps without
    // making the corners feel like glue.
    this.colliders.push({ x, z, r: 1.72 });
    // The fallen arm, in local (-1.85, ·, 0.72), rotated into world.
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const ax = x + (-1.85 * c + 0.72 * s);
    const az = z + (-(-1.85) * s + 0.72 * c);
    this.colliders.push({ x: ax, z: az, r: 0.55 });

    // A deep, wide contact shadow: this is the one object in the arena massive
    // enough that the ground under it should read as permanently in shade.
    this.occluders.push({ x, z, r: 3.6, s: 0.62 });
    this.occluders.push({ x: ax, z: az, r: 1.2, s: 0.4 });

    return mesh;
  }

  dispose() {
    for (const d of this.disposables) d.dispose?.();
    this.mesh?.removeFromParent();
  }
}
