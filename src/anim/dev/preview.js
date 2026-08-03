/**
 * Development harness for src/anim. Not part of the game build — vite only
 * bundles index.html — but it is how the poses in PoseLibrary were checked
 * against the real rig instead of guessed at.
 *
 *   npx vite  ->  http://localhost:5173/src/anim/dev/preview.html
 *
 * window.freeze('attack3', 0.56)  pins a clip at a normalised time
 * window.loco(6.4)                drives the locomotion blend at a given speed
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { EventBus } from '../../core/EventBus.js';
import { Config } from '../../core/Config.js';
import { Random } from '../../core/Random.js';
import { AnimSystem } from '../AnimSystem.js';
import { CLIPS } from '../PoseLibrary.js';
import { GRIP, computeGrip } from '../Stick.js';
import { poseAddEuler, BONE_INDEX } from '../Pose.js';

const canvas = document.getElementById('c');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(2, devicePixelRatio));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;

const scene = new THREE.Scene();
scene.background = new THREE.Color('#191622');
const camera = new THREE.PerspectiveCamera(38, innerWidth / innerHeight, 0.1, 100);
camera.position.set(2.6, 1.35, 3.1);
camera.lookAt(0, 0.95, 0);

const key = new THREE.DirectionalLight('#fff0dd', 3.1);
key.position.set(3, 5, 4);
key.castShadow = true;
key.shadow.mapSize.set(1024, 1024);
key.shadow.camera.left = -3; key.shadow.camera.right = 3;
key.shadow.camera.top = 3; key.shadow.camera.bottom = -1;
scene.add(key);
const rim = new THREE.DirectionalLight('#7fb6ff', 2.2);
rim.position.set(-4, 2.5, -3.5);
scene.add(rim);
scene.add(new THREE.HemisphereLight('#8899cc', '#3a2f28', 0.85));

const ground = new THREE.Mesh(
  new THREE.CircleGeometry(8, 48).rotateX(-Math.PI / 2),
  new THREE.MeshStandardMaterial({ color: new THREE.Color('#3b3346'), roughness: 0.95 })
);
ground.receiveShadow = true;
scene.add(ground);
const grid = new THREE.GridHelper(8, 16, '#5a4f6b', '#3f3750');
grid.position.y = 0.002;
scene.add(grid);

// --- rig --------------------------------------------------------------------
const loader = new GLTFLoader();
const gltf = await loader.loadAsync('/models/player.glb');
const texLoader = new THREE.TextureLoader();
const [base, nrm, orm] = await Promise.all([
  texLoader.loadAsync('/textures/player_basecolor.webp'),
  texLoader.loadAsync('/textures/player_normal.webp'),
  texLoader.loadAsync('/textures/player_orm.webp'),
]);
base.colorSpace = THREE.SRGBColorSpace;
for (const t of [base, nrm, orm]) t.flipY = false;   // GLB convention

const root = new THREE.Group();
root.add(gltf.scene);
scene.add(root);

let skinned = null;
const bones = {};
gltf.scene.traverse((o) => {
  if (o.isSkinnedMesh) {
    skinned = o;
    o.castShadow = true;
    o.frustumCulled = false;
    // Deliberately not the ORM stack: the render subsystem owns the character's
    // real shading, and a flat matte read is what makes silhouette errors
    // obvious here.
    o.material = new THREE.MeshStandardMaterial({
      map: base, normalMap: nrm, roughness: 0.85, metalness: 0,
    });
  }
  if (o.isBone) bones[o.name] = o;
});

// --- fake engine context ----------------------------------------------------
const events = new EventBus();
const player = {
  root, rig: skinned, bones,
  pos: new THREE.Vector3(), vel: new THREE.Vector3(),
  yaw: 0, health: 100, maxHealth: 100,
  state: 'idle', stateTime: 0, comboIndex: 0,
  grounded: true, invulnerable: false, speed01: 0,
  stick: null,
};
const monsters = [];
const services = {
  combat: { player },
  ai: { monsters },
  render: {
    makeMaterial: (o) => new THREE.MeshStandardMaterial({
      color: new THREE.Color(o.color ?? '#ffffff'),
      roughness: o.roughness ?? 0.8,
      metalness: o.metalness ?? 0,
    }),
  },
  world: {
    // a gentle slope so foot IK has something to solve for
    groundHeight: (x, z) => (new URLSearchParams(location.search).has('flat') ? 0 : Math.sin(x * 0.9) * 0.06 + Math.cos(z * 0.7) * 0.05),
  },
};
const ctx = {
  scene, camera, renderer, canvas,
  clock: { elapsed: 0, dt: 0, frame: 0, timeScale: 1 },
  input: { held: () => false, consume: () => false, buffered: () => false },
  events, assets: null, config: Config, rng: new Random(7),
  get: (n) => services[n],
};

const anim = new AnimSystem();
await anim.init(ctx);

// live per-bone offsets, in degrees, for dialling poses in without a rebuild
const tweaks = {};
window.tweak = (name, rx = 0, ry = 0, rz = 0) => { tweaks[name] = [rx, ry, rz]; };
window.clearTweaks = () => { for (const k in tweaks) delete tweaks[k]; };
const patchApply = () => {
  if (!anim.binding || anim.binding.__patched) return;
  anim.binding.__patched = true;
  const orig = anim.binding.apply.bind(anim.binding);
  anim.binding.apply = (pose) => {
    const D = Math.PI / 180;
    for (const k in tweaks) {
      const t = tweaks[k];
      poseAddEuler(pose, BONE_INDEX[k], t[0] * D, t[1] * D, t[2] * D);
    }
    orig(pose);
  };
};

// deform the ground plane to match the fake heightfield so IK is verifiable
if (!new URLSearchParams(location.search).has('flat')) {
  const g = ground.geometry.attributes.position;
  for (let i = 0; i < g.count; i++) {
    const x = g.getX(i), z = g.getZ(i);
    g.setY(i, services.world.groundHeight(x, z));
  }
  g.needsUpdate = true;
  ground.geometry.computeVertexNormals();
  grid.visible = false;
}

// --- drivers ----------------------------------------------------------------
const label = document.getElementById('label');
let frozen = null;
let locoSpeed = 0;

window.freeze = (name, u) => {
  frozen = CLIPS[name] ? { clip: CLIPS[name], u } : null;
  label.textContent = frozen ? `${name} @ ${u.toFixed(2)}` : 'idle';
};
window.loco = (s) => {
  locoSpeed = s;
  frozen = null;
  anim.action.hold = false;
  anim.action.target = 0;
  label.textContent = `locomotion ${s.toFixed(1)} m/s`;
};
window.setPhase = (p) => { anim.phase = p; };
window.regrip = (pitch, roll, along, palm) => {
  if (pitch !== undefined) GRIP.pitch = pitch;
  if (roll !== undefined) GRIP.roll = roll;
  if (along !== undefined) GRIP.alongFingers = along;
  if (palm !== undefined) GRIP.intoPalm = palm;
  const g = computeGrip(anim.binding, 'Right');
  anim.stick.quaternion.copy(g.quaternion);
  anim.stick.position.copy(g.position);
  anim.leftGrip = computeGrip(anim.binding, 'Left');
  label.textContent = `grip pitch=${GRIP.pitch.toFixed(2)} roll=${GRIP.roll.toFixed(2)}`;
};
window.orbit = (a, dist = 3.6, h = 1.5) => {
  camera.position.set(Math.sin(a) * dist, h, Math.cos(a) * dist);
  camera.lookAt(0, 0.92, 0);
};
/**
 * Stick direction in character terms — the only reliable way to dial a grip in
 * without a viewport. right/up/fwd are the rig's own anatomical axes, so
 * "fwd 0.8, up 0.3" means the tip is pointing forward and a little skyward.
 */
window.stickInfo = () => {
  const a = new THREE.Vector3(), b = new THREE.Vector3();
  anim.getStickSegment(a, b);
  const d = b.clone().sub(a).normalize();
  const B = anim.binding;
  const f = B.fwdInRoot, u = B.upInRoot, r = B.rightInRoot;
  const out = { fwd: +d.dot(f).toFixed(2), up: +d.dot(u).toFixed(2), right: +d.dot(r).toFixed(2) };
  label.textContent = `tip fwd=${out.fwd} up=${out.up} right=${out.right}`;
  return out;
};
window.emit = (e, p) => events.emit(e, p);

/** Fake creatures shaped like the entity contract, to exercise MonsterPoser. */
window.spawnMonster = (kind = 'blob', withParts = true) => {
  const g = new THREE.Group();
  g.position.set((monsters.length - 1) * 1.6, 0, -1.4);
  scene.add(g);
  const mk = (name, geo, pos, s = 1) => {
    const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: new THREE.Color('#c86432') }));
    m.name = name; m.position.copy(pos); m.scale.setScalar(s); g.add(m); return m;
  };
  const parts = withParts ? {
    body: mk('body', new THREE.SphereGeometry(0.45, 12, 10), new THREE.Vector3(0, 0.55, 0)),
    head: mk('head', new THREE.SphereGeometry(0.26, 12, 10), new THREE.Vector3(0, 1.05, 0.1)),
    jaw: mk('jaw', new THREE.BoxGeometry(0.3, 0.1, 0.25), new THREE.Vector3(0, 0.92, 0.2)),
    eyeL: mk('eyeLeft', new THREE.SphereGeometry(0.07, 8, 6), new THREE.Vector3(0.12, 1.12, 0.22)),
    eyeR: mk('eyeRight', new THREE.SphereGeometry(0.07, 8, 6), new THREE.Vector3(-0.12, 1.12, 0.22)),
    armLeft: mk('armLeft', new THREE.CapsuleGeometry(0.08, 0.4), new THREE.Vector3(0.42, 0.6, 0)),
    armRight: mk('armRight', new THREE.CapsuleGeometry(0.08, 0.4), new THREE.Vector3(-0.42, 0.6, 0)),
    legLeft: mk('legLeft', new THREE.CapsuleGeometry(0.09, 0.3), new THREE.Vector3(0.18, 0.2, 0)),
    legRight: mk('legRight', new THREE.CapsuleGeometry(0.09, 0.3), new THREE.Vector3(-0.18, 0.2, 0)),
    tail: mk('tail', new THREE.ConeGeometry(0.1, 0.5, 6), new THREE.Vector3(0, 0.5, -0.5)),
    hornLeft: mk('hornLeft', new THREE.ConeGeometry(0.05, 0.2, 5), new THREE.Vector3(0.14, 1.28, 0)),
  } : null;
  if (!withParts) mk('blobBody', new THREE.SphereGeometry(0.5, 12, 10), new THREE.Vector3(0, 0.55, 0));
  const m = {
    root: g, kind, alive: true, health: 40, maxHealth: 40,
    pos: g.position, vel: new THREE.Vector3(), yaw: 0, radius: 0.5,
    state: 'idle', stateTime: 0, telegraph: 0, stagger: 0, parts,
  };
  monsters.push(m);
  return m;
};
window.monsters = monsters;
window.anim = anim;
window.player = player;

const q = new URLSearchParams(location.search);
if (q.has('clip')) window.freeze(q.get('clip'), parseFloat(q.get('u') ?? '0.5'));
else if (q.has('speed')) window.loco(parseFloat(q.get('speed')));
else label.textContent = 'idle';

// --- loop -------------------------------------------------------------------
let last = performance.now();
function tick(now) {
  requestAnimationFrame(tick);
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;

  player.vel.set(0, 0, locoSpeed);   // the rig's anatomical forward is +Z here
  player.speed01 = locoSpeed / Config.player.sprintSpeed;
  player.state = locoSpeed > 0.1 ? 'move' : 'idle';

  if (frozen) {
    const a = anim.action;
    a.clip = frozen.clip;
    a.time = frozen.u * frozen.clip.duration;
    a.weight = 1; a.target = 1; a.hold = true; a.speed = 1;
  }

  anim.update(dt, ctx);
  patchApply();
  anim.lateUpdate(dt, ctx);
  renderer.render(scene, camera);
  ctx.clock.frame++;
  window.__ready = true;
}
requestAnimationFrame(tick);

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});
