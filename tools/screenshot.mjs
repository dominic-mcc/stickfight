/**
 * Headless capture harness — the reviewer's eyes.
 *
 * Boots the dev server, loads the game in Chromium with a real GPU-backed WebGL
 * context, drives scripted input, and writes PNGs plus a JSON report of console
 * errors and measured framerate.
 *
 *   node tools/screenshot.mjs                       # default shot list
 *   node tools/screenshot.mjs --out shots/pass3     # custom output dir
 *   node tools/screenshot.mjs --script combat       # named scenario
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };

const OUT = path.resolve(ROOT, arg('out', 'shots/latest'));
const SCENARIO = arg('script', 'default');
// Random high port by default so several reviewers can capture concurrently
// without fighting over a fixed one.
const PORT = Number(arg('port', 0)) || 5200 + Math.floor(Math.random() * 600);
fs.mkdirSync(OUT, { recursive: true });

// --- dev server ---------------------------------------------------------------
const server = spawn('npx', ['vite', '--port', String(PORT), '--strictPort'], {
  cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
});
const serverLog = [];
server.stdout.on('data', (d) => serverLog.push(d.toString()));
server.stderr.on('data', (d) => serverLog.push(d.toString()));

const waitForServer = async () => {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://localhost:${PORT}/`);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('dev server never came up:\n' + serverLog.join(''));
};

const report = { scenario: SCENARIO, errors: [], warnings: [], shots: [], fps: null };

try {
  await waitForServer();

  // The main menu gates the run, so every harness has to walk through the front
// door before it can test anything behind it. Idempotent: a no-op if the menu
// is already gone.
const dismissMenu = async (pg) => {
  await pg.evaluate(() => {
    const btn = document.querySelector('#ui-root .mm.on [data-a="start"]');
    if (btn) btn.click();
  });
  await pg.waitForTimeout(700);
};

const browser = await chromium.launch({
    args: [
      '--use-gl=angle', '--use-angle=metal',
      '--enable-gpu-rasterization', '--ignore-gpu-blocklist',
      '--enable-unsafe-webgpu',
    ],
  });
  const page = await browser.newPage({
    viewport: { width: 1600, height: 900 },
    deviceScaleFactor: 1.5,
  });

  page.on('console', (m) => {
    const t = m.type();
    if (t === 'error') report.errors.push(m.text());
    else if (t === 'warning') report.warnings.push(m.text());
  });
  page.on('pageerror', (e) => report.errors.push(`PAGEERROR: ${e.message}\n${e.stack ?? ''}`));

  await page.goto(`http://localhost:${PORT}/?debug`, { waitUntil: 'load', timeout: 45000 });

  // The engine signals readiness by exposing itself; poll rather than sleep so
  // slow asset decodes don't produce a screenshot of an empty canvas.
  await page.waitForFunction(() => !!globalThis.game, null, { timeout: 60000 })
    .catch(() => report.errors.push('TIMEOUT: window.game never appeared — engine failed to boot'));
await dismissMenu(page);

  await page.waitForTimeout(1500);   // let one full frame settle + textures upload

  const shot = async (name) => {
    const p = path.join(OUT, `${name}.png`);
    await page.screenshot({ path: p });
    report.shots.push(path.relative(ROOT, p));
  };

  const key = async (code, ms) => {
    await page.keyboard.down(code);
    await page.waitForTimeout(ms);
    await page.keyboard.up(code);
  };

  /**
   * Swing by driving the action directly instead of synthesising a mouse click.
   *
   * Input.js gates attack/heavy behind pointer lock — the first mousedown only
   * calls requestPointerLock() and returns. Headless Chromium never grants the
   * lock, so EVERY scripted click was a no-op and no capture ever contained a
   * real swing. Going through input.setAction is the same code path the mouse
   * handler uses once locked, minus the gate.
   */
  const swing = async (heavy = false) => {
    const ok = await page.evaluate((h) => {
      const inp = globalThis.game?.input;
      if (!inp?.setAction) return false;
      inp.setAction(h ? 'heavy' : 'attack', true);
      setTimeout(() => inp.setAction(h ? 'heavy' : 'attack', false), 45);
      return true;
    }, heavy);
    if (!ok) report.errors.push('HARNESS: game.input.setAction unavailable — cannot swing');
    return ok;
  };

  const SCENARIOS = {
    default: async () => {
      await shot('01-idle');
      await key('KeyW', 900);
      await shot('02-run');
      await swing();
      await page.waitForTimeout(160);
      await shot('03-attack');
      await page.waitForTimeout(500);
      await key('Space', 80);
      await page.waitForTimeout(120);
      await shot('04-dodge');
      await page.waitForTimeout(2000);
      await shot('05-settled');
    },
    combat: async () => {
      await key('KeyW', 1400);
      for (let i = 0; i < 4; i++) {
        await swing();
        await page.waitForTimeout(180);
        await shot(`combo-${i}`);
      }
      await page.waitForTimeout(1200);
      await shot('combo-after');
    },
    idle: async () => {
      for (let i = 0; i < 4; i++) { await shot(`idle-${i}`); await page.waitForTimeout(700); }
    },

    pause: async () => {
      await shot('before');
      // A real key press, not a synthetic KeyboardEvent: dispatched events are
      // untrusted and were silently not opening the menu.
      await page.keyboard.press('Escape');
      await page.waitForTimeout(700);
      report.menuOpen = await page.evaluate(() => {
        const el = document.querySelector('#ui-root .row[data-k="voiceGain"]');
        if (!el) return 'row missing';
        return el.getBoundingClientRect().width > 0 ? 'visible' : 'hidden';
      });
      await shot('menu');
    },

    /**
     * Stages a guaranteed hit. Monsters spawn at the arena rim, so the scripted
     * scenarios above only ever swing at air — impacts, hitstop, trails and gibs
     * never fire and cannot be reviewed. Here we drag a live monster into the
     * player's reach through window.game, then swing and capture on tight
     * intervals to catch the impact frame itself.
     */
    impact: async () => {
      // The opening wave has an entrance delay, so monsters do not exist for the
      // first few seconds. Wait for one rather than staging into an empty array.
      await page.waitForFunction(() => {
        const m = globalThis.game?.systems?.get('ai')?.monsters;
        return !!m && m.some((x) => x && x.alive !== false);
      }, null, { timeout: 30000 }).catch(() => report.errors.push('TIMEOUT: no monsters ever spawned'));

      const staged = await page.evaluate(() => {
        const g = globalThis.game;
        const ai = g?.systems?.get('ai');
        const combat = g?.systems?.get('combat');
        const p = combat?.player;
        if (!p) return { ok: false, why: 'no combat.player' };
        const mons = ai?.monsters ?? [];
        const alive = mons.filter((m) => m && m.alive !== false);
        if (!alive.length) return { ok: false, why: `no live monsters (${mons.length} total)` };
        // place two right in front of the player, facing him
        const yaw = p.yaw ?? 0;
        const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
        alive.slice(0, 2).forEach((m, i) => {
          const d = 1.5 + i * 0.5;
          const sx = i === 0 ? 0.4 : -0.5;
          m.pos.set(p.pos.x + fx * d + sx, p.pos.y, p.pos.z + fz * d);
          m.root?.position.copy(m.pos);
          m.vel?.set(0, 0, 0);
        });
        return { ok: true, moved: Math.min(2, alive.length), total: mons.length };
      });
      report.staged = staged;

      // Count real combat events rather than inferring impact from pixels. The
      // previous pass reviewed "combat" screenshots in which no swing had ever
      // fired; a counter makes that failure mode impossible to repeat silently.
      await page.evaluate(() => {
        const g = globalThis.game;
        const tally = { hit: 0, hitstop: 0, kill: 0, attack: 0, states: [] };
        globalThis.__tally = tally;
        g.events.on('combat:hit', () => tally.hit++);
        g.events.on('combat:hitstop', () => tally.hitstop++);
        g.events.on('combat:kill', () => tally.kill++);
        g.events.on('player:attack', () => tally.attack++);
        setInterval(() => {
          const s = g.systems.get('combat')?.player?.state;
          if (s && tally.states[tally.states.length - 1] !== s) tally.states.push(s);
        }, 30);
      });

      await page.waitForTimeout(120);
      await shot('00-staged');

      // burst of captures around the swing to catch windup / contact / follow-through
      await swing();
      for (let i = 0; i < 8; i++) {
        await page.waitForTimeout(55);
        await shot(`hit-${String(i).padStart(2, '0')}`);
      }
      await page.waitForTimeout(400);
      await shot('hit-settle');

      // heavy, for the bigger impact
      await swing(true);
      for (let i = 0; i < 6; i++) {
        await page.waitForTimeout(70);
        await shot(`heavy-${String(i).padStart(2, '0')}`);
      }

      report.combat = await page.evaluate(() => globalThis.__tally);
      if (report.combat && report.combat.attack === 0) {
        report.errors.push('VERIFY: no player:attack fired — the swing never happened');
      }
      if (report.combat && report.combat.hit === 0) {
        report.errors.push('VERIFY: no combat:hit fired — swings never connected with the staged monster');
      }
    },
  };

  await (SCENARIOS[SCENARIO] ?? SCENARIOS.default)();

  // measured framerate over a 2s window
  report.fps = await page.evaluate(async () => {
    let n = 0;
    const t0 = performance.now();
    await new Promise((res) => {
      const tick = () => { n++; performance.now() - t0 < 2000 ? requestAnimationFrame(tick) : res(); };
      requestAnimationFrame(tick);
    });
    return +(n / ((performance.now() - t0) / 1000)).toFixed(1);
  }).catch(() => null);

  report.stats = await page.evaluate(() => {
    const r = globalThis.game?.renderer;
    if (!r) return null;
    return { calls: r.info.render.calls, triangles: r.info.render.triangles, programs: r.info.programs?.length };
  }).catch(() => null);

  await browser.close();
} catch (e) {
  report.errors.push(`HARNESS: ${e.message}`);
} finally {
  server.kill('SIGTERM');
}

fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(report.errors.length ? 1 : 0);
