import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { EV } from './events.js';

/**
 * Asset loading with real progress reporting. Everything is registered up front
 * so the loading bar reflects actual work rather than guessing.
 */
export class Assets {
  static name = 'assets';

  #gltf = new GLTFLoader();
  #tex = new THREE.TextureLoader();
  #cache = new Map();
  #total = 0;
  #done = 0;

  constructor(events) { this.events = events; }

  #tick(label) {
    this.#done++;
    this.events?.emit(EV.LOAD_PROGRESS, { loaded: this.#done, total: this.#total, label });
  }

  async loadAll(manifest, renderer) {
    this.#total = Object.keys(manifest).length;
    this.#done = 0;
    const maxAniso = renderer?.capabilities?.getMaxAnisotropy?.() ?? 4;

    const entries = await Promise.all(
      Object.entries(manifest).map(async ([key, spec]) => {
        const value = await this.#loadOne(spec, maxAniso);
        this.#tick(spec.label ?? key);
        return [key, value];
      })
    );

    for (const [k, v] of entries) this.#cache.set(k, v);
    return this;
  }

  async #loadOne(spec, maxAniso) {
    if (spec.type === 'gltf') {
      const g = await this.#gltf.loadAsync(spec.url);
      return g;
    }
    if (spec.type === 'json') {
      const r = await fetch(spec.url);
      if (!r.ok) throw new Error(`asset fetch failed: ${spec.url} (${r.status})`);
      return r.json();
    }
    // texture
    const t = await this.#tex.loadAsync(spec.url);
    // sRGB for anything the eye reads as colour; normal/ORM stay linear or the
    // lighting maths is silently wrong.
    t.colorSpace = spec.srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = Math.min(4, maxAniso);
    t.wrapS = t.wrapT = spec.wrap ?? THREE.ClampToEdgeWrapping;
    // flipY MUST stay true here. The rule "glTF uses flipY=false" applies to
    // textures embedded in the GLB, which GLTFLoader unpacks itself. These are
    // loaded standalone via TextureLoader and applied to UVs that FBXLoader had
    // already flipped into three.js convention during conversion. Forcing false
    // inverts V a second time and scatters every UV island across the atlas.
    t.flipY = spec.flipY ?? true;
    t.needsUpdate = true;
    return t;
  }

  get(key) {
    const v = this.#cache.get(key);
    if (v === undefined) throw new Error(`asset "${key}" not loaded`);
    return v;
  }

  has(key) { return this.#cache.has(key); }
}

/** What the game needs on disk, and how to interpret each file. */
export const MANIFEST = {
  playerModel: { type: 'gltf', url: 'models/player.glb', label: 'character rig' },
  playerRig: { type: 'json', url: 'models/player.rig.json', label: 'rig manifest' },
  playerBase: { type: 'tex', url: 'textures/player_basecolor.webp', srgb: true, label: 'character albedo' },
  playerNormal: { type: 'tex', url: 'textures/player_normal.webp', srgb: false, label: 'character normals' },
  playerORM: { type: 'tex', url: 'textures/player_orm.webp', srgb: false, label: 'character surface' },
};
