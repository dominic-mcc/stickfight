/**
 * Proves the game is playable with the keyboard alone — no mouse, no pointer
 * lock. Mouse attacks are gated behind pointer lock, which headless Chromium
 * never grants and a trackpad user may never trigger, so these bindings are the
 * only path for some players.
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const PORT = 5700 + Math.floor(Math.random() * 200);

const server = spawn('npx', ['vite', '--port', String(PORT), '--strictPort'], {
  cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
});
for (let i = 0; i < 100; i++) {
  try { if ((await fetch(`http://localhost:${PORT}/`)).ok) break; } catch {}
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

await page.goto(`http://localhost:${PORT}/?debug`, { waitUntil: 'load', timeout: 45000 });
await page.waitForFunction(() => !!globalThis.game, null, { timeout: 60000 });
await dismissMenu(page);
await page.waitForTimeout(1200);

// NOTE: the mouse is never used anywhere below.
const tally = async () => page.evaluate(() => {
  const g = globalThis.game;
  if (globalThis.__kb) return globalThis.__kb;
  const t = { attack: 0, dodge: 0, hit: 0 };
  globalThis.__kb = t;
  g.events.on('player:attack', () => t.attack++);
  g.events.on('player:dodge', () => t.dodge++);
  g.events.on('combat:hit', () => t.hit++);
  return t;
});
await tally();

const press = async (code, ms = 60) => {
  await page.keyboard.down(code);
  await page.waitForTimeout(ms);
  await page.keyboard.up(code);
  await page.waitForTimeout(140);
};

out.pointerLocked = await page.evaluate(() => !!document.pointerLockElement);

// J = light swing
await press('KeyJ');
out.afterJ = await page.evaluate(() => ({ ...globalThis.__kb }));

// K = heavy swing
await press('KeyK', 80);
out.afterK = await page.evaluate(() => ({ ...globalThis.__kb }));

// Space = dodge
await press('Space', 50);
out.afterSpace = await page.evaluate(() => ({ ...globalThis.__kb }));

// Arrow keys must turn the camera.
const yaw0 = await page.evaluate(() => globalThis.game.camera.rotation.y);
await page.keyboard.down('ArrowLeft');
await page.waitForTimeout(500);
await page.keyboard.up('ArrowLeft');
await page.waitForTimeout(200);
const yaw1 = await page.evaluate(() => globalThis.game.camera.rotation.y);
out.cameraYawDelta = +(yaw1 - yaw0).toFixed(4);

// W must still move the player.
const p0 = await page.evaluate(() => { const p = globalThis.game.systems.get('combat').player.pos; return [p.x, p.z]; });
await press('KeyW', 600);
const p1 = await page.evaluate(() => { const p = globalThis.game.systems.get('combat').player.pos; return [p.x, p.z]; });
out.moveDistance = +Math.hypot(p1[0] - p0[0], p1[1] - p0[1]).toFixed(3);

await browser.close();
server.kill('SIGTERM');

const pass =
  out.afterJ.attack >= 1 &&
  out.afterK.attack > out.afterJ.attack &&
  out.afterSpace.dodge >= 1 &&
  Math.abs(out.cameraYawDelta) > 0.15 &&
  out.moveDistance > 0.5 &&
  out.errors.length === 0;

console.log(JSON.stringify(out, null, 2));
console.log(pass ? '\nPASS — playable with keyboard only' : '\nFAIL');
process.exit(pass ? 0 : 1);
