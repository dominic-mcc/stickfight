/**
 * Proves both restart paths recover the game.
 *
 * The bug this guards against: restart armed a countdown that ticked inside
 * UISystem.update(), but pausing calls engine.stop() — so restarting from the
 * pause menu killed the loop the countdown depended on and the button was inert
 * forever. Only a manual browser reload recovered.
 *
 * A sentinel on window proves an actual page reload happened.
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const argv = process.argv.slice(2);
const urlArg = argv.indexOf('--url') >= 0 ? argv[argv.indexOf('--url') + 1] : null;

// --url points at an already-running server (i.e. the real dist build the
// player is using). Without it we spin up vite and test the source.
const PORT = 5800 + Math.floor(Math.random() * 190);
const BASE = urlArg ?? `http://localhost:${PORT}`;
let server = null;
if (!urlArg) {
  server = spawn('npx', ['vite', '--port', String(PORT), '--strictPort'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
}
for (let i = 0; i < 100; i++) {
  try { if ((await fetch(`${BASE}/`)).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 200));
}

const out = { errors: [] };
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

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=metal'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on('console', (m) => { if (m.type() === 'error') out.errors.push(m.text()); });
page.on('pageerror', (e) => out.errors.push(`PAGEERROR: ${e.message}`));

const boot = async () => {
  await page.waitForFunction(() => !!globalThis.game, null, { timeout: 60000 });
await dismissMenu(page);
  await page.waitForTimeout(1400);
  await page.evaluate(() => { globalThis.__sentinel = 1; });
};

await page.goto(`${BASE}/?debug`, { waitUntil: 'load', timeout: 45000 });
await boot();

// --- path 1: pause menu -> Restart run -------------------------------------
await dismissMenu(page);
await page.keyboard.press('Escape');
await page.waitForTimeout(600);
out.pauseMenuVisible = await page.evaluate(() =>
  !!document.querySelector('#ui-root .ov.pz')?.classList.contains('on'));
out.engineStoppedWhilePaused = await page.evaluate(() => {
  const f0 = globalThis.game.clock.frame;
  return new Promise((r) => setTimeout(() => r(globalThis.game.clock.frame === f0), 300));
});

await page.click('#ui-root [data-a="restart"]');
await page.waitForTimeout(2500);
// A restart reloads, and a fresh load now opens the main menu with the engine
// stopped — which is correct. Walk through it before asking whether the game
// is running, or we would be asserting that the title screen plays itself.
await dismissMenu(page);
out.pauseRestart = {
  reloaded: await page.evaluate(() => globalThis.__sentinel === undefined),
  running: await page.evaluate(() => {
    const f0 = globalThis.game?.clock?.frame ?? -1;
    return new Promise((r) => setTimeout(() => r((globalThis.game?.clock?.frame ?? -1) > f0), 300));
  }).catch(() => false),
};

// --- path 2: death -> Try again --------------------------------------------
await boot();
await page.evaluate(() => globalThis.game.events.emit('player:died', {}));
await page.waitForTimeout(2000);
out.gameOverVisible = await page.evaluate(() => {
  const b = [...document.querySelectorAll('#ui-root button')].find((x) => /try again/i.test(x.textContent));
  return !!b && b.getBoundingClientRect().width > 0;
});
await page.evaluate(() => {
  [...document.querySelectorAll('#ui-root button')].find((x) => /try again/i.test(x.textContent))?.click();
});
await page.waitForTimeout(2500);
await dismissMenu(page);
out.deathRestart = {
  reloaded: await page.evaluate(() => globalThis.__sentinel === undefined),
  running: await page.evaluate(() => {
    const f0 = globalThis.game?.clock?.frame ?? -1;
    return new Promise((r) => setTimeout(() => r((globalThis.game?.clock?.frame ?? -1) > f0), 300));
  }).catch(() => false),
};

await browser.close();
server?.kill('SIGTERM');

const pass =
  out.pauseMenuVisible === true &&
  out.engineStoppedWhilePaused === true &&
  out.pauseRestart.reloaded === true && out.pauseRestart.running === true &&
  out.gameOverVisible === true &&
  out.deathRestart.reloaded === true && out.deathRestart.running === true &&
  out.errors.length === 0;

console.log(JSON.stringify(out, null, 2));
console.log(pass ? '\nPASS — both restart paths recover' : '\nFAIL');
process.exit(pass ? 0 : 1);
