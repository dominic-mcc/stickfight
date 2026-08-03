/**
 * One-shot asset pipeline: source FBX -> public/models/player.glb
 *
 * The source FBX embeds four 4K PBR maps (~25MB of PNG). We strip them here and
 * export geometry + skeleton only; the optimized maps ship as separate files and
 * are re-bound at runtime. See tools/optimize-textures.mjs.
 *
 * Runs in bare Node, so the DOM surface FBXLoader touches for embedded images is
 * shimmed below rather than pulling in jsdom.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');

// --- minimal DOM shim: FBXLoader builds blob URLs for embedded textures, and
// GLTFExporter probes for canvas when it sees image data. Neither path produces
// output we keep, so they only need to not throw.
globalThis.self ??= globalThis;
if (typeof URL.createObjectURL !== 'function') {
  URL.createObjectURL = () => 'data:image/png;base64,';
  URL.revokeObjectURL = () => {};
}
// Never fires load/error, so the decode simply never completes — harmless, since
// every texture slot is nulled before export.
const stubElement = () => ({
  style: {},
  getContext: () => null,
  toDataURL: () => 'data:image/png;base64,',
  setAttribute() {},
  removeAttribute() {},
  addEventListener() {},
  removeEventListener() {},
  hasAttribute: () => false,
});
globalThis.document ??= {
  createElement: stubElement,
  createElementNS: stubElement,
};
globalThis.window ??= globalThis;

// GLTFExporter reads its assembled Blob back through FileReader.
if (typeof globalThis.FileReader !== 'function') {
  globalThis.FileReader = class {
    readAsArrayBuffer(blob) {
      blob.arrayBuffer().then((b) => {
        this.result = b;
        this.onloadend?.({ target: this });
      });
    }
  };
}

const THREE = await import('three');
const { FBXLoader } = await import('three/examples/jsm/loaders/FBXLoader.js');
const { GLTFExporter } = await import('three/examples/jsm/exporters/GLTFExporter.js');
const { mergeVertices } = await import('three/examples/jsm/utils/BufferGeometryUtils.js');

const srcFbx = process.argv[2];
const outGlb = process.argv[3] ?? path.join(ROOT, 'public/models/player.glb');

const buf = fs.readFileSync(srcFbx);
const arrayBuffer = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

const loader = new FBXLoader();
const group = loader.parse(arrayBuffer, '');

// --- inventory + strip textures ------------------------------------------------
let skinned = null;
const bones = [];
group.traverse((o) => {
  if (o.isSkinnedMesh && !skinned) skinned = o;
  if (o.isBone) bones.push(o.name);
  if (o.material) {
    const list = Array.isArray(o.material) ? o.material : [o.material];
    const swapped = list.map((m) => {
      for (const slot of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap',
        'emissiveMap', 'specularMap', 'bumpMap', 'displacementMap', 'alphaMap']) {
        if (m[slot]) { m[slot].dispose?.(); m[slot] = null; }
      }
      // FBX yields Phong; the runtime rebinds a custom material anyway, but a
      // Standard placeholder keeps the GLB spec-clean and warning-free.
      const std = new THREE.MeshStandardMaterial({ name: m.name || 'PlayerBody' });
      m.dispose?.();
      return std;
    });
    o.material = Array.isArray(o.material) ? swapped : swapped[0];
  }
});

if (!skinned) throw new Error('no SkinnedMesh found in source FBX');

// FBXLoader emits fully unindexed geometry, which triples vertex payload. Weld
// it back; skin attributes ride along since mergeVertices is attribute-generic.
const rawVerts = skinned.geometry.attributes.position.count;
skinned.geometry = mergeVertices(skinned.geometry);
skinned.geometry.computeVertexNormals();

const geo = skinned.geometry;
const vtx = geo.attributes.position.count;
const tris = (geo.index ? geo.index.count : vtx) / 3;

// --- normalize transform: FBX ships in centimetres with a Y-up/Z-up ambiguity.
// Bake to a metres-scaled, Y-up, origin-at-feet rig so gameplay code can assume
// 1 unit == 1 metre and never touch a magic scale factor again.
group.updateWorldMatrix(true, true);
const bbox = new THREE.Box3().setFromObject(group);
const size = new THREE.Vector3();
bbox.getSize(size);

const TARGET_HEIGHT = 1.8; // metres, a plausible adult
const scale = TARGET_HEIGHT / size.y;

const root = new THREE.Group();
root.name = 'PlayerRig';
root.add(group);
root.scale.setScalar(scale);
root.updateWorldMatrix(true, true);

// re-measure after scaling, then drop so feet sit on y=0 and XZ is centred
const bbox2 = new THREE.Box3().setFromObject(root);
const c = new THREE.Vector3();
bbox2.getCenter(c);
group.position.x -= c.x / scale;
group.position.z -= c.z / scale;
group.position.y -= bbox2.min.y / scale;
root.updateWorldMatrix(true, true);

const finalBox = new THREE.Box3().setFromObject(root);
const finalSize = new THREE.Vector3();
finalBox.getSize(finalSize);

// --- export --------------------------------------------------------------------
const exporter = new GLTFExporter();
const glb = await exporter.parseAsync(root, { binary: true, embedImages: false, onlyVisible: false });

fs.mkdirSync(path.dirname(outGlb), { recursive: true });
fs.writeFileSync(outGlb, Buffer.from(glb));

const manifest = {
  source: path.basename(srcFbx),
  generated: 'tools/convert-rig.mjs',
  verticesRaw: rawVerts,
  vertices: vtx,
  triangles: tris,
  bones: bones.length,
  boneNames: bones,
  hasUV: !!geo.attributes.uv,
  hasNormal: !!geo.attributes.normal,
  hasSkinIndex: !!geo.attributes.skinIndex,
  appliedScale: scale,
  heightMetres: +finalSize.y.toFixed(4),
  bounds: {
    min: finalBox.min.toArray().map((n) => +n.toFixed(4)),
    max: finalBox.max.toArray().map((n) => +n.toFixed(4)),
  },
  glbBytes: glb.byteLength,
};
fs.writeFileSync(path.join(ROOT, 'public/models/player.rig.json'), JSON.stringify(manifest, null, 2));

console.log(JSON.stringify({ ...manifest, boneNames: `[${bones.length} bones]` }, null, 2));
