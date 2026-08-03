# Stick Fight

**▶ [Play it in your browser](https://nhaouari.github.io/stickfight/)** — no install, no plugin.

A third-person stylized comedy brawler built with Three.js. One arena, one
hard-hatted construction worker, one gnarled stick, and a roster of monsters
with very poor impulse control.

---

## Why this exists

**This game is designed for AI application learning purposes.** It is a worked
example of what AI-assisted development actually looks like on a real,
non-trivial project — not a toy demo, but a complete game with rendering,
animation, combat, AI, audio, VFX, UI and a performance budget.

It is deliberately useful as a study piece because it shows the *whole* process,
including the parts that usually get edited out:

- **A hard constraint, solved.** The supplied character model arrived rigged but
  with **zero animation clips**. Every pose in the game — idle breathing, the
  three-hit combo, the death pratfall — is generated in code. So are the
  monsters, the arena, and every synthesised sound.
- **Verification over assertion.** Every fix here is checked in a real browser
  with a real GPU context. The `tools/verify-*.mjs` scripts each document the
  specific bug they exist to prevent, several of which were subtle enough to
  survive multiple review passes.
- **The wrong turns are in the git history.** Commit messages record what was
  misdiagnosed and why — a CSS comment containing backticks that broke a build,
  a `backdrop-filter` that cost 20fps while invisible, a test harness that
  measured nothing because pointer lock silently swallowed every click.

### Learn more about creative AI applications

Explore more AI application patterns, creative use cases and hands-on learning
at **[GPT4AR.com](https://GPT4AR.com)** — a platform for understanding how AI is
applied to real creative and technical problems.

---

## Play

| Action | Mouse | Keyboard | Gamepad |
|---|---|---|---|
| Move | — | `W A S D` | Left stick |
| Look around | Mouse | `↑ ↓ ← →` | Right stick |
| Swing | `LMB` | `J` / `F` / `Enter` | `X` |
| Heavy swing | `RMB` | `K` / `G` | `Y` / `RT` |
| Dodge | — | `Space` | `B` |
| Sprint | — | `Shift` | `L3` |
| Pause | — | `Esc` / `P` | `Start` |

Click the arena once to capture the mouse. The game is **fully playable without
a mouse** — the arrow keys turn the camera.

**The run:** ten waves, escalating toward a finale against Sir Clangworth the
Enormous. Beat him and you win, then you can continue into endless waves. Every
crate, barrel and hay bale is breakable, and roughly half drop a medkit — look
for the red beam of light.

---

## Run it locally

```bash
npm install
npm run dev          # dev server with hot reload
npm run build        # production build into dist/
npm run serve        # serve dist/ with correct cache headers
```

Then open <http://localhost:5173/>. Add `?debug` to expose the engine as
`window.game` and enable the `F3` performance overlay.

---

## How it is built

Eleven subsystems behind a fixed update order, communicating over an event bus,
with strict directory ownership so each can be worked on independently.

| Directory | Responsibility |
|---|---|
| `src/core/` | Engine loop, events, input, assets, config, pooling |
| `src/render/` | Renderer, post stack, lighting, shared stylized material |
| `src/world/` | Procedural arena, props, foliage, destructible physics |
| `src/anim/` | Procedural posing, springs, IK — no animation clips exist |
| `src/ai/` | Monster brains, steering, wave director, boss |
| `src/combat/` | Character controller, combo state machine, hit detection |
| `src/camera/` | Follow rig, collision, shake, framing |
| `src/audio/` | Synthesised SFX and adaptive music, plus voice clips |
| `src/vfx/` | Pooled particles, trails, impacts, decals |
| `src/ui/` | Menu, HUD, damage numbers, victory and pause screens |
| `src/pickups/` | Health drops from smashed props |

`docs/ARCHITECTURE.md` is the contract those subsystems were built against.
`docs/REVIEW.md` is the quality bar they were reviewed against.

**Performance budget:** 60fps at 1080p, ≤150 draw calls, ≤400k triangles, zero
per-frame allocation in hot paths. Currently ~60fps at ~110 draw calls.

### Asset pipeline

```bash
npm run assets:rig     # FBX -> public/models/player.glb
npm run assets:audio   # trim voice clips to the segments actually used
```

The rig is welded from 8.4MB to **2.1MB**, and four 4K PBR maps are repacked
into three WebP textures — 24.1MB to **584KB**, a 42× reduction. The source FBX
is not committed; the pipeline output in `public/` is what the game loads.

### Verification

```bash
npm run verify:all     # the full suite, in a real browser
npm run grip:check     # 8-angle turntable on the stick grip
node tools/screenshot.mjs --script impact   # staged, verified landed hit
```

---

## Credits

**Created by Noureddine Haouari**

Learn more about creative AI applications and use cases at
**[GPT4AR.com](https://GPT4AR.com)**.

Built with [Three.js](https://threejs.org/). Developed with
[Claude Code](https://claude.com/claude-code).
