# Stick Fight

A third-person stylized comedy brawler in Three.js. One arena, one hard-hatted
construction worker, one gnarled stick, and a roster of monsters with very poor
impulse control.

**Created by Noureddine Haouari** — learn more about AI through
[GPT4AR.com](https://GPT4AR.com).

## Run it

```bash
npm install
npm run dev          # dev server with hot reload
npm run build        # production build into dist/
npm run serve        # serve dist/ with correct cache headers
```

Then open <http://localhost:5173/>. Click the arena once to capture the mouse.

| Action | Mouse | Keyboard |
|---|---|---|
| Move | — | `W A S D` |
| Look | Mouse | `↑ ↓ ← →` |
| Swing | `LMB` | `J` / `F` / `Enter` |
| Heavy swing | `RMB` | `K` / `G` |
| Dodge | — | `Space` |
| Sprint | — | `Shift` |
| Pause | — | `Esc` / `P` |

Gamepad is supported. `?debug` exposes the engine as `window.game` and enables
the `F3` performance overlay.

## The run

Ten waves, escalating toward a finale against Sir Clangworth the Enormous.
Beating him wins the run and unlocks endless waves. Every crate, barrel and hay
bale is breakable, and roughly half of them drop a medkit.

## Assets

The character is a supplied rigged FBX — 23 bones, **no animation clips at all**.
Every pose in the game is authored procedurally in `src/anim/`. The build
pipeline welds the mesh (8.4MB → 2.1MB) and repacks four 4K PBR maps into three
WebP textures (24.1MB → 584KB).

```bash
npm run assets:rig     # FBX -> public/models/player.glb
npm run assets:audio   # trim the voice clips to the segments actually used
```

## Architecture

`docs/ARCHITECTURE.md` is the contract: eleven subsystems behind a fixed update
order, talking over an event bus, with strict directory ownership.
`docs/REVIEW.md` is the quality bar they were built against.

## Verification

Everything is checked in a real browser with a real GPU context, not asserted
in a unit test:

```bash
npm run verify:all       # the whole suite
npm run grip:check       # 8-angle turntable on the stick grip
node tools/screenshot.mjs --script impact   # staged, verified landed hit
```

Each `tools/verify-*.mjs` documents the bug it exists to prevent.
