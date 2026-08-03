/**
 * Animation review harness.
 *
 * The shared `tools/screenshot.mjs` captures the game as a player sees it, which
 * is the right test for "does the fight read" but a useless one for "is the
 * follow-through on frame 14 of the death clip any good": the camera is 6m back,
 * the character is 300px tall, and a clip that lasts 1.6s cannot be stepped.
 *
 * This drives the same real game — same rig, same materials, same lighting, no
 * preview-scene approximations — but pins the follow camera, freezes one clip at
 * a chosen normalised time, and frames the character (or one body part) tight
 * enough to actually judge a pose. It is the only way to do a frame-by-frame
 * pass on death, victory, stagger and land, none of which a scripted playthrough
 * reliably produces on demand.
 *
 *   node src/anim/dev/shoot.mjs --out shots/anim-frames
 *   node src/anim/dev/shoot.mjs --set grip --out shots/anim-grip
 *
 * Sets: `clips` (every action clip, sampled across its length), `grip` (hand and
 * weapon, very tight), `loco` (the three gait cycles, phase-stepped).
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };

const OUT = path.resolve(ROOT, arg('out', 'shots/anim-frames'));
const SET = arg('set', 'clips');
const PORT = Number(arg('port', 0)) || 5900 + Math.floor(Math.random() * 400);
fs.mkdirSync(OUT, { recursive: true });

// detached, so the whole process group can be signalled: `npx` forks vite, and
// SIGTERMing only the npx wrapper leaves a dev server (and its file watchers)
// alive after every run. Twenty of those pin the machine and the next reviewer
// measures 15fps on a build that does 60.
const server = spawn('npx', ['vite', '--port', String(PORT), '--strictPort'], {
  cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
});
const killServer = () => { try { process.kill(-server.pid, 'SIGKILL'); } catch { server.kill('SIGKILL'); } };
process.on('exit', killServer);
process.on('SIGINT', () => { killServer(); process.exit(1); });
const log = [];
server.stdout.on('data', (d) => log.push(d.toString()));
server.stderr.on('data', (d) => log.push(d.toString()));

const waitForServer = async () => {
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`http://localhost:${PORT}/`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('dev server never came up:\n' + log.join(''));
};

const report = { set: SET, errors: [], shots: [] };

/** Installed once in the page: everything the harness needs to pin a frame. */
const PAGE_SETUP = () => {
  const g = globalThis.game;
  const anim = g.systems.get('anim');
  const cam = g.systems.get('camera');
  const ai = g.systems.get('ai');
  const combat = g.systems.get('combat');

  // Pin the camera: the follow rig would otherwise drift, shake and re-frame
  // between shots, and two poses photographed from two angles cannot be compared.
  if (cam) { cam.lateUpdate = () => {}; cam.update = () => {}; }
  // Monsters wander into frame and block the subject.
  if (ai?.monsters) for (const m of ai.monsters) { if (m?.root) m.root.visible = false; }
  g.__aiHide = () => { if (ai?.monsters) for (const m of ai.monsters) { if (m?.root) m.root.visible = false; } };

  const p = combat?.player;
  if (p) { p.vel?.set(0, 0, 0); p.yaw = 0; }

  globalThis.__anim = {
    anim, cam, p,
    /**
     * Freeze one action clip at normalised time u, at full weight.
     *
     * Re-asserted every frame rather than set once: the monsters are hidden but
     * still swinging, and a PLAYER_DAMAGED event fires playClip('stagger'),
     * which quietly replaced the frame under test. Five "different" probe rows
     * came back byte-identical before this was pinned.
     */
    freeze(name, u) {
      const c = globalThis.__CLIPS[name];
      if (!c) throw new Error('no clip ' + name);
      anim.__freeze = { clip: c, u };
      return c.duration;
    },
    spin(rate) { anim.__spin = rate; },
    stopLoco() { anim.__loco = null; anim.__lockPhase = undefined; },
    release() {
      anim.__freeze = null;
      const a = anim.action;
      a.clip = null; a.weight = 0; a.target = 0; a.speed = 1; a.hold = false;
    },
    /**
     * Drive the locomotion blend at a given speed with an explicit phase.
     *
     * The velocity has to be re-asserted every frame from inside the update
     * wrapper: combat runs before anim and rewrites player.vel from input, so
     * setting it once here left anim reading a speed of zero — the first pass of
     * this harness photographed five "run" phases that were all the idle pose
     * with a locked clock, and they duly looked like a man standing still.
     */
    loco(speed, phase) {
      anim.__loco = { speed, phase };
      anim.__lockPhase = phase;
    },
    /** Point the pinned camera at a world point from a spherical offset. */
    look(tx, ty, tz, dist, yaw, pitch) {
      const c = g.ctx.camera;
      const cy = Math.cos(pitch) * dist;
      c.position.set(
        tx + Math.sin(yaw) * cy,
        ty + Math.sin(pitch) * dist,
        tz + Math.cos(yaw) * cy
      );
      c.lookAt(tx, ty, tz);
      c.updateMatrixWorld(true);
    },
    playerPos() {
      const r = combat.player.root;
      return [r.position.x, r.position.y, r.position.z];
    },
    /**
     * Heights of the joints that are allowed to touch the floor and the ones
     * that are not. "Does the pose clip through the ground" is a number, not an
     * opinion, and reading it beats squinting at a screenshot for the frames
     * where the character is face-down and half the body is behind dirt.
     */
    probe() {
      const b = anim.binding?.bones ?? {};
      const y0 = combat.player.root.position.y;
      const out = {};
      for (const n of ['Head', 'Neck', 'Spine2', 'Hips', 'LeftHand', 'RightHand',
        'LeftFoot', 'RightFoot', 'LeftToeBase', 'RightToeBase']) {
        if (b[n]) out[n] = +(b[n].matrixWorld.elements[13] - y0).toFixed(3);
      }
      const s = anim.stickRef;
      if (s) {
        const t = s.tip.clone().applyMatrix4(s.obj.matrixWorld);
        const u = s.butt.clone().applyMatrix4(s.obj.matrixWorld);
        out.stickTipY = +(t.y - y0).toFixed(3);
        out.stickLen = +t.distanceTo(u).toFixed(3);
        out.stickScale = +s.obj.scale.x.toFixed(5);
        out.nominal = s.nominalLength ? +s.nominalLength.toFixed(3) : null;
      }
      return out;
    },
  };

  // Lock the locomotion phase every frame when asked, so a gait can be stepped —
  // and lock the FACING, which matters more than it sounds: combat turns the
  // player toward whatever monster is nearest, so two frames shot from the same
  // pinned camera were being shot from two different angles relative to the
  // character, and every "the club is through his face" read was a projection
  // artefact rather than a pose. Yaw 0 faces -Z, so a camera at +Z is behind him.
  const origUpdate = anim.update.bind(anim);
  anim.update = (dt, ctx) => {
    // Emptying the roster is the only reliable way to stop the fight: hidden
    // monsters keep attacking, the player dies, and the game-over screen reloads
    // the page — which takes the whole harness with it, mid-shoot.
    if (ai?.monsters?.length) ai.monsters.length = 0;
    const pl = combat?.player;
    if (pl) {
      // Spin mode drives the yaw instead of pinning it, which is the only way to
      // exercise the turn-in-place layer: it is keyed off yaw RATE.
      if (anim.__spin) pl.yaw += anim.__spin * Math.min(dt, 1 / 30);
      else pl.yaw = 0;
      pl.root.rotation.set(0, pl.yaw, 0); pl.root.updateMatrixWorld(true);
      // The monsters are only hidden, not disabled — they carry on chewing on a
      // stationary player, and the game-over screen reloads the page, which
      // takes the harness with it. Keep him alive for the length of the shoot.
      pl.health = pl.maxHealth ?? 100;
      pl.invulnerable = true;
    }
    const lo = anim.__loco;
    if (lo && pl) {
      pl.state = 'move';
      pl.speed01 = lo.speed / 8.6;
      pl.grounded = true;
      pl.vel?.set(0, 0, -lo.speed);
    }
    // Emptying the roster (above) trips a WAVE_CLEAR, which fires the victory
    // taunt — so every "idle" and "turn" frame this harness ever shot was
    // secretly the victory pose with the club planted in the dirt, and three
    // reviews in a row read that as a broken turn-in-place layer. Nothing that
    // is not explicitly under test may drive the action layer.
    if (!anim.__freeze) {
      const n = anim.action.clip?.name;
      if (n === 'victory' || n === 'death' || n === 'stagger') {
        anim.action.clip = null; anim.action.weight = 0;
        anim.action.target = 0; anim.action.hold = false;
      }
    }
    const fr = anim.__freeze;
    if (fr) {
      const a = anim.action;
      a.clip = fr.clip;
      a.speed = 0;               // update() advances by dt*speed, so it stays put
      a.time = fr.u * fr.clip.duration;
      a.prevU = fr.u;
      a.weight = 1; a.target = 1; a.hold = true; a.firedImpact = true;
    }
    origUpdate(dt, ctx);
    if (anim.__lockPhase !== undefined) anim.phase = anim.__lockPhase;
  };
};

try {
  await waitForServer();
  const browser = await chromium.launch({
    args: ['--use-gl=angle', '--use-angle=metal', '--enable-gpu-rasterization', '--ignore-gpu-blocklist'],
  });
  const page = await browser.newPage({
    // Tall, because a standing figure is tall. Scale factor 1: these are review
    // frames, not marketing renders, and a 53-shot pass at 2x fills a disk.
    viewport: { width: 900, height: 1000 },
    deviceScaleFactor: 1,
  });
  page.on('console', (m) => { if (m.type() === 'error') report.errors.push(m.text()); });
  page.on('pageerror', (e) => report.errors.push(`PAGEERROR: ${e.message}`));

  await page.goto(`http://localhost:${PORT}/?debug`, { waitUntil: 'load', timeout: 45000 });
  await page.waitForFunction(() => !!globalThis.game?.systems?.get('anim'), null, { timeout: 60000 });
  await page.waitForTimeout(2500);

  /**
   * The game reloads itself on some transitions, which drops everything the
   * harness installed. Re-arm rather than dying 47 shots into a 53-shot pass.
   */
  const ensure = async () => {
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        if (await page.evaluate(() => !!globalThis.__anim)) return;
        await page.waitForFunction(() => !!globalThis.game?.systems?.get('anim'), null, { timeout: 60000 });
        await page.waitForTimeout(1800);
        // The clip table lives in a module; re-import it in the page so the
        // harness can name clips instead of poking at whatever is playing.
        await page.evaluate(async () => {
          const m = await import('/src/anim/PoseLibrary.js');
          globalThis.__CLIPS = m.CLIPS;
        });
        await page.evaluate(PAGE_SETUP);
        return;
      } catch (err) {
        // A navigation mid-evaluate destroys the context; wait it out and re-arm.
        await page.waitForTimeout(700);
      }
    }
    throw new Error('could not arm the page harness');
  };

  await ensure();

  /** page.evaluate, but it survives the page reloading underneath it. */
  const ev = async (fn, arg) => {
    for (let i = 0; i < 4; i++) {
      await ensure();
      try { return await page.evaluate(fn, arg); } catch { await page.waitForTimeout(500); }
    }
    throw new Error('evaluate kept failing');
  };

  const freeze = (name, u) => ev(([n, uu]) => globalThis.__anim.freeze(n, uu), [name, u]);

  const shot = async (name) => {
    await ev(() => globalThis.game.__aiHide?.());
    const p = path.join(OUT, `${name}.png`);
    await page.screenshot({ path: p });
    report.shots.push(path.relative(ROOT, p));
  };

  /**
   * Frame the whole figure. `yaw` is measured around the character: 0 puts the
   * camera directly BEHIND him (he faces -Z), which is the angle the game camera
   * actually uses and therefore the only one whose overlaps mean anything.
   */
  const frameBody = (yaw = -0.8, dist = 3.5, pitch = 0.16, dy = 0.95) => ev(
    ([y, d, pi, h]) => {
      const a = globalThis.__anim;
      const [x, , z] = a.playerPos();
      a.look(x, h, z, d, y, pi);
    }, [yaw, dist, pitch, dy]
  );

  const ANGLES = { r: -0.8, p: 1.62 };   // rear three-quarter, and left profile

  const SETS = {
    clips: async () => {
      const plan = [
        ['idle', [0.0, 0.30, 0.57, 0.60, 0.64, 0.69, 0.82], 'r'],
        ['attack1', [0.0, 0.20, 0.37, 0.44, 0.60, 0.85], 'rp'],
        ['attack3', [0.22, 0.35, 0.42, 0.55, 0.74], 'r'],
        ['heavy', [0.13, 0.30, 0.40, 0.46, 0.56, 0.76], 'rp'],
        ['dodge', [0.11, 0.28, 0.46, 0.60, 0.74, 0.90], 'p'],
        ['stagger', [0.0, 0.13, 0.22, 0.48, 0.80], 'rp'],
        ['death', [0.08, 0.30, 0.44, 0.58, 0.70, 0.86, 1.0], 'p'],
        ['victory', [0.13, 0.27, 0.42, 0.48, 0.64, 0.78], 'r'],
        ['land', [0.02, 0.17, 0.26, 0.55, 0.90], 'p'],
      ];
      for (const [name, us, views] of plan) {
        for (const u of us) {
          await freeze(name, u);
          for (const v of views) {
            await frameBody(ANGLES[v]);
            await page.waitForTimeout(130);
            await frameBody(ANGLES[v]);
            await shot(`${name}-${v}-${String(Math.round(u * 100)).padStart(3, '0')}`);
          }
        }
      }
      await ev(() => globalThis.__anim.release());
    },

    grip: async () => {
      const plan = [['idle', 0.0], ['attack1', 0.20], ['attack1', 0.44],
        ['heavy', 0.30], ['heavy', 0.46], ['victory', 0.42]];
      for (const [name, u] of plan) {
        await freeze(name, u);
        await page.waitForTimeout(140);
        for (const [tag, yaw] of [['a', 2.2], ['b', 3.9]]) {
          await ev(([y]) => {
            const a = globalThis.__anim;
            const b = a.anim.binding?.bones?.RightHand;
            const e = b.matrixWorld.elements;
            a.look(e[12], e[13], e[14], 0.8, y, 0.1);
          }, [yaw]);
          await page.waitForTimeout(60);
          await shot(`grip-${name}-${Math.round(u * 100)}-${tag}`);
        }
      }
      await ev(() => globalThis.__anim.release());
    },

    /**
     * Per-system CPU cost, read out of perf's own attribution rather than
     * guessed at. `anim` runs every frame on 23 bones plus every monster, so
     * "is the animation layer what is costing the frame" needs a number.
     */
    cost: async () => {
      await page.waitForTimeout(4000);
      report.cost = await ev(() => {
        const t = globalThis.game.systems.get('perf')?.timing;
        if (!t) return { error: 'no timing' };
        const out = { cpuMs: +(t.cpuMs ?? 0).toFixed(3), otherMs: +(t.otherMs ?? 0).toFixed(3) };
        for (const s of (t.ranked ?? [])) out[s.name] = +s.ms.toFixed(3);
        return out;
      });
    },

    /**
     * Turn in place. Spin the character at a fixed yaw rate and photograph the
     * feet through two full pivot cycles — the feet either step or they skate,
     * and only a sequence shows which.
     */
    turn: async () => {
      await ev(() => globalThis.__anim.spin(1.9));
      for (let i = 0; i < 10; i++) {
        await page.waitForTimeout(150);
        await ev(([]) => {
          const a = globalThis.__anim;
          const [x, , z] = a.playerPos();
          // Camera orbits with him so the feet stay in frame and in the same
          // relative view; a fixed camera would just show him rotating away.
          a.look(x, 0.55, z, 2.6, a.anim.player.yaw + Math.PI, 0.30);
        }, []);
        await shot(`turn-${String(i).padStart(2, '0')}`);
      }
      await ev(() => globalThis.__anim.spin(0));
    },

    /** Sweep the wrist roll so the right value is chosen by looking, not guessing. */
    roll: async () => {
      for (const [name, u] of [['idle', 0.0], ['heavy', 0.46]]) {
        await freeze(name, u);
        for (const r of [-2.2, -1.5, -0.8, 0, 0.8, 1.6]) {
          await ev(([rr]) => { globalThis.__anim.anim.gripRoll = rr; }, [r]);
          await page.waitForTimeout(140);
          await ev(([y]) => {
            const a = globalThis.__anim;
            const e = a.anim.binding.bones.RightHand.matrixWorld.elements;
            a.look(e[12], e[13], e[14], 0.62, y, 0.1);
          }, [2.2]);
          await page.waitForTimeout(60);
          await shot(`roll-${name}-${String(Math.round(r * 100)).replace('-', 'm')}`);
        }
      }
    },

    /** Numbers only, no PNGs: joint heights across every clip. */
    probe: async () => {
      const plan = [
        ['idle', [0, 0.46]], ['walk', []], ['attack1', [0.2, 0.44]],
        ['heavy', [0.3, 0.46, 0.56]], ['dodge', [0.28, 0.46, 0.72]],
        ['stagger', [0.13, 0.22]],
        ['death', [0.3, 0.5, 0.58, 0.62, 0.68, 0.74, 0.86, 1.0]],
        ['victory', [0.42]], ['land', [0.17]],
      ];
      report.probe = {};
      for (const [name, us] of plan) {
        for (const u of us) {
          await freeze(name, u);
          await page.waitForTimeout(110);
          await ensure();
          report.probe[`${name}@${u}`] = await ev(() => globalThis.__anim?.probe?.() ?? {});
        }
      }
      await ev(() => globalThis.__anim.release());
      await page.waitForTimeout(400);
      report.probe['rest'] = await ev(() => globalThis.__anim?.probe?.() ?? {});
    },

    loco: async () => {
      for (const [tag, spd] of [['walk', 2.4], ['run', 6.0], ['sprint', 8.4]]) {
        for (const ph of [0, 0.125, 0.25, 0.375, 0.5]) {
          await ev(([s, p2]) => globalThis.__anim.loco(s, p2), [spd, ph]);
          await frameBody(2.9, 4.0, 0.10, 0.95);
          await page.waitForTimeout(420);   // let moveAmount damp all the way in
          await frameBody(2.9, 4.0, 0.10, 0.95);
          await shot(`${tag}-${String(Math.round(ph * 1000)).padStart(3, '0')}`);
        }
      }
      await ev(() => globalThis.__anim.stopLoco());
    },
  };

  await (SETS[SET] ?? SETS.clips)();
  await browser.close();
} catch (e) {
  report.errors.push(`HARNESS: ${e.message}\n${e.stack ?? ''}`);
} finally {
  killServer();
}

fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ...report, shots: report.shots.length }, null, 2));
process.exit(report.errors.length ? 1 : 0);
