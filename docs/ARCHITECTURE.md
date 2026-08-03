# Architecture Contract

**This file is the coordination contract between parallel subsystem authors. Read it fully
before writing code. Violating file ownership breaks other people's work.**

Game: third-person stylized comedy action. One arena, one player with a wooden stick,
a handful of exaggerated cartoon monsters. Target: premium commercial polish.

---

## 1. File ownership (hard rule)

Each subsystem owns exactly one directory and may create any files inside it. **Never edit
a file outside your directory.** If you need something from another subsystem, use the
event bus or the service registry.

| Directory | Owner | Responsibility |
|---|---|---|
| `src/core/` | architecture | Engine loop, events, services, input, assets, config, pooling, RNG |
| `src/render/` | rendering | Renderer, post stack, lighting rig, shared material/shading system, tone mapping, shadows |
| `src/anim/` | animation | Procedural pose library, blend layers, spring dynamics, IK, locomotion |
| `src/combat/` | combat | Hit detection, damage, hitstop, combo state machine, knockback, i-frames |
| `src/ai/` | ai | Monster brains, steering, group coordination, telegraphs |
| `src/world/` | environment | Arena geometry, props, foliage, ground material, set dressing |
| `src/camera/` | camera | Follow rig, collision, shake, framing, target assist |
| `src/audio/` | audio | Procedural synth SFX, adaptive music, spatial mixing |
| `src/vfx/` | vfx | Particles, trails, impacts, decals, shader effects |
| `src/ui/` | ui | HUD, health, combo counter, damage numbers, menus, tutorial |
| `src/perf/` | optimization | Instancing helpers, LOD, culling, pools, perf HUD, adaptive quality |

`src/main.js`, `index.html`, `vite.config.js`, `docs/` are owned by architecture only.

---

## 2. Units and conventions

- **1 unit = 1 metre.** Y is up. The player rig is exactly 1.8m tall, feet at y=0.
- Angles in radians. `yaw` is rotation about +Y, 0 = facing **-Z**.
- Time in seconds. `dt` is always the already-clamped frame delta.
- Colours authored in **sRGB** hex; three.js colour management is enabled globally, so
  write `new Color('#ff8844')` and let the renderer linearize. Never pre-linearize by hand.
- All physics is custom and gameplay-first. There is no rigid-body library — do not add one.

## 3. Lifecycle

Every subsystem is a class implementing this shape. All hooks are optional except `name`.

```js
export class MySystem {
  static name = 'mySystem';          // key in the service registry
  async init(ctx) {}                 // await asset work here; runs once, in registration order
  fixedUpdate(fdt, ctx) {}           // deterministic sim, 60Hz, may run 0..N times per frame
  update(dt, ctx) {}                 // per-frame logic, after all fixedUpdate steps
  lateUpdate(dt, ctx) {}             // after animation/transforms settle — camera reads here
  render(dt, ctx) {}                 // only rendering owns this
  dispose() {}
}
```

`ctx` is the shared engine context, identical every call:

```js
ctx = {
  scene,        // THREE.Scene
  camera,       // THREE.PerspectiveCamera
  renderer,     // THREE.WebGLRenderer  (null until rendering.init resolves)
  clock: { elapsed, dt, frame, timeScale },
  input,        // core/Input instance
  events,       // core/EventBus instance
  assets,       // core/Assets instance
  config,       // core/Config — live-tunable values
  get(name),    // service registry lookup, e.g. ctx.get('vfx')
  rng,          // seeded Random
}
```

**Update order is fixed:** `input → ai → combat → anim → world → vfx → perf → camera(lateUpdate) → ui → render`.
Order is declared in `src/core/systemOrder.js` (architecture-owned). If you need a different
slot, ask — do not reorder it yourself.

## 4. Talking across subsystems

Prefer **events** for anything fire-and-forget, **services** for querying state.

```js
ctx.events.emit('combat:hit', payload);
ctx.events.on('combat:hit', (payload) => {});   // returns an unsubscribe fn
```

Canonical event names live in `src/core/events.js` as string constants. **Adding a new
event: add the constant there, in the same PR/turn as the emitter.** Never invent an
untyped string inline. Payload shapes are documented alongside each constant.

The load-bearing ones every subsystem should know:

| Event | Payload | Meaning |
|---|---|---|
| `combat:hit` | `{ attacker, target, point, normal, damage, heavy }` | A strike connected |
| `combat:hitstop` | `{ duration }` | Freeze-frame request; core applies it to `timeScale` |
| `combat:kill` | `{ target, point }` | Monster died |
| `player:attack` | `{ index, heavy }` | Combo step began |
| `player:dodge` | `{ dir }` | Dodge started |
| `player:damaged` | `{ amount, from }` | Player took damage |
| `camera:shake` | `{ amplitude, duration, frequency }` | Shake request |
| `vfx:impact` | `{ point, normal, kind, scale }` | Spawn an impact effect |
| `audio:play` | `{ id, position, pitch, gain }` | One-shot sound |

## 5. Rendering contract (everyone must follow)

The rendering subsystem owns a shared stylized shading model. **Do not construct raw
`MeshStandardMaterial` in your own subsystem** — you will get an object that doesn't
match the art direction and doesn't receive the rim/grade treatment.

```js
const mat = ctx.get('render').makeMaterial({
  color: '#c86432',
  roughness: 0.7,
  metalness: 0.0,
  rim: 1.0,        // rim-light strength multiplier
  band: 0.35,      // toon banding amount, 0 = smooth PBR
});
```

- Anything that moves and is larger than ~0.3m casts shadows. Small debris does not.
- Additive/emissive VFX must set `toneMapped = false` so bloom reads correctly.
- The post stack renders the scene; **never call `renderer.render()` outside `src/render/`.**

## 6. Art direction

Stylized world, photoreal player rig graded to match. Punchy high-chroma palette, strong
key/rim separation, generous bloom, subtle toon banding on a PBR base. Comedy comes from
exaggerated silhouettes, animation timing, and physics overreaction — not from ugliness.
Everything on screen should look deliberate.

## 7. Performance budget

Target **60fps at 1080p on integrated graphics**, 120fps on discrete.

- ≤ 150 draw calls, ≤ 400k triangles on screen.
- Zero per-frame allocation in `update`/`fixedUpdate` — reuse scratch vectors, pool everything.
  Allocating a `new THREE.Vector3()` inside a loop that runs 60×/sec is a bug, not a style issue.
- One shared particle system per VFX category, instanced. Not one mesh per particle.
- Textures: WebP, ≤2048, mipmapped, anisotropy 4.

## 8. Assets on disk

| Path | What |
|---|---|
| `public/models/player.glb` | 32,617 verts / 49,974 tris / 28 bones, 1.8m, feet at origin |
| `public/models/player.rig.json` | Rig manifest: bone names, bounds, source stats |
| `public/textures/player_basecolor.webp` | sRGB albedo |
| `public/textures/player_normal.webp` | Tangent-space normal |
| `public/textures/player_orm.webp` | R=AO, G=roughness, B=metalness |

**The rig has no animation clips.** All player motion is authored procedurally in `src/anim/`.

**Rest pose is a T-POSE** — upper arms horizontal (5.3° droop), palms down, legs straight.
Every authored pose must be expressed as a delta from T-pose, so the first thing the
animation layer needs is a calibration offset bringing the rig to a neutral A-pose idle.

**The skeleton has exactly 23 bones.** The source FBX had 28, but the five `_end` leaf
helpers (`Head_end`, `LeftHand_end`, `RightHand_end`, `LeftToeBase_end`, `RightToeBase_end`)
are not skin-bound and were dropped during glTF export. **Do not look them up — they do not
exist at runtime.** If you need a hand or head tip position, derive it by offsetting along
the parent bone's local axis.

Exact runtime bone names, and the exact hierarchy:

```
root
└─ Hips
   ├─ LeftUpLeg  → LeftLeg  → LeftFoot  → LeftToeBase
   ├─ RightUpLeg → RightLeg → RightFoot → RightToeBase
   └─ Spine → Spine1 → Spine2
                       ├─ Neck → Head
                       ├─ LeftShoulder  → LeftArm  → LeftForeArm  → LeftHand
                       └─ RightShoulder → RightArm → RightForeArm → RightHand
```

Useful rest-pose world positions (metres, character 1.8m tall, feet at y=0):

| Bone | Position |
|---|---|
| `Hips` | (0.00, 0.920, 0.053) |
| `Spine2` | (0.00, 1.222, 0.017) |
| `Neck` | (0.00, 1.354, -0.001) |
| `Head` | (0.00, 1.395, 0.000) |
| `LeftHand` / `RightHand` | (±0.516, 1.280, 0.054) |
| `LeftFoot` | (0.139, 0.098, -0.022) |

The skinned mesh is named `Mesh_0001`. Attributes: `position, normal, uv, skinIndex,
skinWeight`. There is **no tangent attribute** — three.js derives tangents in the fragment
shader, which is fine, but don't assume `geometry.attributes.tangent` exists.

Monsters and the stick are **generated in code** — no external meshes. This is deliberate:
it keeps the download tiny and lets silhouettes be tuned directly.

## 9. Entity contract (who owns what state)

There is no ECS. Two subsystems own the game's actors, and everyone else reads them.

**`combat` owns the player.** Movement and combat are one state machine — attacking
roots you, dodging *is* movement — so splitting them across subsystems would mean two
things fighting over the same transform. Exposed as `ctx.get('combat').player`:

```js
player = {
  root,            // THREE.Group — authoritative transform, feet at its origin
  rig,             // THREE.SkinnedMesh
  bones,           // { Hips, Spine, ..., RightHand } lookup by exact bone name
  stick,           // THREE.Object3D parented to the RightHand bone
  pos, vel,        // Vector3, metres and m/s
  yaw,             // radians, current facing
  health, maxHealth,
  state,           // 'idle'|'move'|'attack'|'dodge'|'hit'|'dead'
  stateTime,       // seconds in current state
  comboIndex,      // 0..3, which swing of the chain
  grounded, invulnerable,
  speed01,         // 0..1 normalized planar speed — anim's main locomotion input
}
```

**`ai` owns the monsters.** Exposed as `ctx.get('ai').monsters` — a live array of:

```js
monster = {
  root, kind, alive, health, maxHealth,
  pos, vel, yaw, radius,
  state, stateTime,
  telegraph,       // 0..1 windup progress, drives VFX/audio warning
  stagger,         // >0 while reeling from a hit
  parts,           // named THREE.Object3D handles for procedural animation
}
```

`anim` poses both but owns neither transform: it writes **bone rotations only**, never
`root.position`. `vfx`, `audio`, `ui`, and `camera` are read-only consumers of both.

Monster geometry is built in `ai` (or `world` for shared primitives) and must use
`ctx.get('render').makeMaterial()`.

## 10. Quality bar

Reviewed ruthlessly against commercial stylized action games. A system is done when it
would not look out of place in a shipped title. Specifically:

- **Responsiveness beats realism.** Input-to-visible-response under 100ms, always.
- Every action needs anticipation, impact, and follow-through. No linear interpolation
  where a curve belongs; no instant snaps where a spring belongs.
- Every hit needs hitstop, shake, a sound, a particle, and a knockback. All five.
- Nothing pops in or out. Fade, scale, or dissolve.
- No placeholder text, no untextured grey, no default three.js blue-grey fog.
