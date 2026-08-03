/**
 * Exact draw-call attribution.
 *
 * `renderer.info.render.calls` tells you *that* you are over budget. It does not
 * tell you *whose* budget it is, which is the only question worth asking in a
 * ten-author project. This wraps `renderer.renderBufferDirect` — the single
 * funnel every draw in three.js passes through, including the shadow pass and
 * every fullscreen post quad — and takes a before/after delta of the renderer's
 * own counters around each call. That makes the attribution exact rather than a
 * scene-graph estimate: instanced meshes, multi-material groups and morph
 * variants all count exactly as the driver sees them.
 *
 * Passes are separated because they have completely different owners:
 *   `main`    the scene as the player sees it            — whoever built the mesh
 *   `shadow`  the depth pass, one draw per caster        — mesh owner + rendering
 *   `post`    fullscreen quads (bloom mips, grade, FXAA) — rendering, always
 *
 * Cost while armed is one Map-free property read and two integer subtractions
 * per draw. It is armed for exactly one frame at a time, so it never appears in
 * a profile of the steady state.
 */

/** Top-level scene node name → the subsystem that owns it. */
const OWNER_BY_PREFIX = [
  ['vfx:', 'vfx'],
  ['fx:', 'vfx'],
  ['ui:', 'ui'],
  ['world', 'world'],
  ['terrain', 'world'],
  ['prop', 'world'],
  ['foliage', 'world'],
  ['backdrop', 'world'],
  ['boundary', 'world'],
  ['monster', 'ai'],
  ['mon:', 'ai'],
  ['player', 'combat'],
  ['stick', 'combat'],
  ['sky', 'render'],
  ['light', 'render'],
];

function ownerOf(name) {
  const n = name.toLowerCase();
  for (let i = 0; i < OWNER_BY_PREFIX.length; i++) {
    if (n.startsWith(OWNER_BY_PREFIX[i][0])) return OWNER_BY_PREFIX[i][1];
  }
  return null;
}

/**
 * Walk to the outermost named ancestor and use that for the owner, but keep the
 * nearest useful name for the detail line — "world / props" is actionable,
 * "world" alone is not and "Mesh_0031" is noise.
 */
function tagFor(object, sceneRoot) {
  let node = object;
  let top = null;
  let second = null;
  while (node && node !== sceneRoot) {
    if (node.parent === sceneRoot) top = node;
    else if (node.parent?.parent === sceneRoot) second = node;
    node = node.parent;
  }
  if (!top) return { owner: 'render', label: object.name || object.type };

  const topName = top.name || top.type;
  const owner = ownerOf(topName) ?? 'world';
  const detail = second?.name || (top === object ? '' : object.name);
  const label = detail && detail !== topName ? `${topName}/${detail}` : topName;
  return { owner, label };
}

class Bucket {
  constructor(key) {
    this.key = key;
    this.draws = 0;
    this.shadow = 0;
    this.tris = 0;
    this.objects = 0;
  }
  reset() { this.draws = this.shadow = this.tris = this.objects = 0; }
}

export class DrawCallAudit {
  /** Last completed audit. Null until one has run. */
  last = null;

  /** Rolling summary the overlay reads: biggest first, max 4 owners. */
  top = [];

  #renderer = null;
  #orig = null;
  #armed = false;
  #capturing = false;
  #scene = null;
  #hook = null;
  #waiters = [];

  #buckets = new Map();     // owner -> Bucket
  #details = new Map();     // label -> Bucket
  #passes = { main: 0, shadow: 0, post: 0 };
  #passTris = { main: 0, shadow: 0, post: 0 };
  #seenOwner = new Set();
  #seenDetail = new Set();

  constructor() {
    this.#hook = (camera, scene, geometry, material, object, group) => {
      const info = this.#renderer.info.render;
      const c0 = info.calls;
      const t0 = info.triangles;
      this.#orig.call(this.#renderer, camera, scene, geometry, material, object, group);
      const dc = info.calls - c0;
      const dt = info.triangles - t0;
      if (dc <= 0 && dt <= 0) return;

      // `scene === null` is three's own signal that this is the shadow depth
      // pass; anything whose scene is not ours is a post-stack fullscreen quad.
      const pass = scene === null ? 'shadow' : scene === this.#scene ? 'main' : 'post';
      this.#passes[pass] += dc;
      this.#passTris[pass] += dt;

      if (pass === 'post') {
        this.#add(this.#buckets, 'render:post', dc, dt, pass, object);
        this.#add(this.#details, `post/${material?.name || material?.type || 'pass'}`, dc, dt, pass, object);
        return;
      }

      let tag = object.__perfTag;
      if (tag === undefined || tag.root !== this.#scene) {
        tag = tagFor(object, this.#scene);
        tag.root = this.#scene;
        object.__perfTag = tag;
      }
      this.#add(this.#buckets, tag.owner, dc, dt, pass, object);
      this.#add(this.#details, tag.label, dc, dt, pass, object);
    };
  }

  #add(map, key, dc, dt, pass, object) {
    let b = map.get(key);
    if (!b) { b = new Bucket(key); map.set(key, b); }
    b.draws += dc;
    b.tris += dt;
    if (pass === 'shadow') b.shadow += dc;
    // Distinct meshes, not distinct draws: a mesh drawn once in the main pass
    // and again into the shadow map is one object costing two calls, and
    // conflating the two hides exactly the ratio you want to see. Each object
    // lands in exactly one bucket per map, so one Set per map is enough.
    const seen = map === this.#buckets ? this.#seenOwner : this.#seenDetail;
    if (!seen.has(object)) { seen.add(object); b.objects++; }
  }

  /**
   * Arm for the next rendered frame.
   * @returns {Promise<object>} the finished report
   */
  request(renderer, scene) {
    this.#renderer = renderer;
    this.#scene = scene;
    this.#armed = true;
    return new Promise((resolve) => this.#waiters.push(resolve));
  }

  /** True while an audit is in flight — skip re-arming. */
  get pending() { return this.#armed || this.#capturing; }

  /**
   * Call at the top of the frame, before rendering. Installs the hook on an
   * armed frame and harvests the previous one.
   */
  beginFrame(renderer, scene) {
    if (this.#capturing) this.#finish();
    if (!this.#armed) return;
    if (!renderer?.renderBufferDirect) { this.#armed = false; return; }
    this.#renderer = renderer;
    this.#scene = scene;
    this.#armed = false;
    this.#capturing = true;

    for (const b of this.#buckets.values()) b.reset();
    for (const b of this.#details.values()) b.reset();
    this.#passes.main = this.#passes.shadow = this.#passes.post = 0;
    this.#passTris.main = this.#passTris.shadow = this.#passTris.post = 0;
    this.#seenOwner.clear();
    this.#seenDetail.clear();

    this.#orig = renderer.renderBufferDirect;
    renderer.renderBufferDirect = this.#hook;
  }

  #finish() {
    this.#capturing = false;
    if (this.#orig) {
      this.#renderer.renderBufferDirect = this.#orig;
      this.#orig = null;
    }

    const bySubsystem = [];
    for (const b of this.#buckets.values()) {
      if (b.draws === 0) continue;
      bySubsystem.push({ key: b.key, draws: b.draws, shadow: b.shadow, tris: b.tris, objects: b.objects });
    }
    bySubsystem.sort((a, z) => z.draws - a.draws);

    const detail = [];
    for (const b of this.#details.values()) {
      if (b.draws === 0) continue;
      detail.push({ key: b.key, draws: b.draws, shadow: b.shadow, tris: b.tris, objects: b.objects });
    }
    detail.sort((a, z) => z.draws - a.draws);

    const p = this.#passes;
    const total = p.main + p.shadow + p.post;
    this.last = {
      total,
      passes: { ...p },
      passTriangles: { ...this.#passTris },
      triangles: this.#passTris.main + this.#passTris.shadow + this.#passTris.post,
      bySubsystem,
      detail: detail.slice(0, 24),
    };

    this.top.length = 0;
    for (let i = 0; i < bySubsystem.length && i < 4; i++) {
      const b = bySubsystem[i];
      this.top.push({ key: b.key, draws: b.draws, objects: b.objects, shadow: b.shadow });
    }

    const ws = this.#waiters;
    this.#waiters = [];
    for (let i = 0; i < ws.length; i++) ws[i](this.last);
  }

  /** A compact human-readable breakdown, for the console. */
  format() {
    const r = this.last;
    if (!r) return '[perf] no audit captured yet';
    const lines = [
      `[perf] ${r.total} draw calls  ·  main ${r.passes.main} / shadow ${r.passes.shadow} / post ${r.passes.post}`,
      `       ${(r.triangles / 1000).toFixed(0)}k triangles rasterised`,
      '       ─ by subsystem ──────────────────────',
    ];
    for (const s of r.bySubsystem) {
      lines.push(`       ${s.key.padEnd(12)} ${String(s.draws).padStart(4)} draws` +
        (s.shadow ? ` (${s.shadow} shadow)` : '') +
        `  ${(s.tris / 1000).toFixed(0)}k tris  ${s.objects} objects`);
    }
    lines.push('       ─ heaviest nodes ────────────────────');
    for (let i = 0; i < Math.min(10, r.detail.length); i++) {
      const d = r.detail[i];
      lines.push(`       ${d.key.padEnd(26)} ${String(d.draws).padStart(4)} draws  ${(d.tris / 1000).toFixed(0)}k`);
    }
    return lines.join('\n');
  }

  dispose() {
    if (this.#orig && this.#renderer) this.#renderer.renderBufferDirect = this.#orig;
    this.#orig = null;
    this.#capturing = this.#armed = false;
    this.#buckets.clear();
    this.#details.clear();
    this.#seenOwner.clear();
    this.#seenDetail.clear();
    this.#waiters.length = 0;
    this.#renderer = null;
    this.#scene = null;
  }
}
