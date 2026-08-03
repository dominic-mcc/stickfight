import fs from 'node:fs';
globalThis.self ??= globalThis;
const stub = () => ({ style:{}, getContext:()=>null, setAttribute(){}, addEventListener(){}, removeEventListener(){} });
globalThis.document ??= { createElement: stub, createElementNS: stub };
globalThis.window ??= globalThis;

const THREE = await import('three');
const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');

const p = '/Users/noureddinehaouari/Projects/simple game/public/models/player.glb';
const b = fs.readFileSync(p);
const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const g = await new GLTFLoader().parseAsync(ab, '');

const scene = g.scene;
scene.updateWorldMatrix(true, true);

const bones = {};
let skinned = null;
scene.traverse(o => { if (o.isBone) bones[o.name] = o; if (o.isSkinnedMesh) skinned = o; });

const wp = (n) => { const v = new THREE.Vector3(); bones[n]?.getWorldPosition(v); return v; };
const f = (v) => `(${v.x.toFixed(3)}, ${v.y.toFixed(3)}, ${v.z.toFixed(3)})`;

console.log('bones found:', Object.keys(bones).length);
for (const n of ['Hips','Spine2','Neck','Head','LeftShoulder','LeftArm','LeftForeArm','LeftHand','RightHand','LeftUpLeg','LeftLeg','LeftFoot','LeftToeBase'])
  console.log(`  ${n.padEnd(14)} ${f(wp(n))}`);

const sh = wp('LeftShoulder'), arm = wp('LeftArm'), fore = wp('LeftForeArm'), hand = wp('LeftHand');
const upper = new THREE.Vector3().subVectors(fore, arm).normalize();
const lower = new THREE.Vector3().subVectors(hand, fore).normalize();
// angle of upper arm below horizontal
const droop = THREE.MathUtils.radToDeg(Math.asin(-upper.y));
console.log('\nupper-arm dir', f(upper), '-> droop below horizontal:', droop.toFixed(1) + ' deg');
console.log('fore-arm  dir', f(lower));
console.log('POSE:', droop < 12 ? 'T-POSE (arms horizontal)' : droop < 55 ? 'A-POSE' : 'ARMS-DOWN');

// bone hierarchy
const root = Object.values(bones).find(b2 => !b2.parent?.isBone);
const dump = (b2, d=0) => { console.log('  '+'  '.repeat(d)+b2.name); b2.children.filter(c=>c.isBone).forEach(c=>dump(c,d+1)); };
console.log('\nhierarchy:'); if (root) dump(root);

console.log('\nskinned mesh:', skinned?.name, 'attrs:', Object.keys(skinned?.geometry.attributes ?? {}).join(', '));
console.log('skeleton bones:', skinned?.skeleton?.bones.length);
