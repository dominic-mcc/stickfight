/**
 * Proves the recorded voice clips actually load, decode and fire on the real
 * game events — a successful build only proves the files were copied.
 *
 * Chromium is launched with the autoplay gate disabled so the AudioContext can
 * start without a synthetic gesture.
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const PORT = 5300 + Math.floor(Math.random() * 400);

const server = spawn('npx', ['vite', '--port', String(PORT), '--strictPort'], {
  cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
});
for (let i = 0; i < 100; i++) {
  try { if ((await fetch(`http://localhost:${PORT}/`)).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 200));
}

const out = { errors: [], warnings: [] };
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
  args: ['--use-gl=angle', '--use-angle=metal', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on('console', (m) => {
  if (m.type() === 'error') out.errors.push(m.text());
  if (m.type() === 'warning') out.warnings.push(m.text());
});
page.on('pageerror', (e) => out.errors.push(`PAGEERROR: ${e.message}`));

await page.goto(`http://localhost:${PORT}/?debug`, { waitUntil: 'load', timeout: 45000 });
await page.waitForFunction(() => !!globalThis.game, null, { timeout: 60000 });
await dismissMenu(page);

// A real gesture, so the context boots exactly as it would for a player.
await page.mouse.click(640, 360);
await page.waitForTimeout(400);

// Wait for both clips to decode.
out.loaded = await page.waitForFunction(() => {
  const v = globalThis.game?.systems?.get('audio')?.voice;
  return v?.ready ? v.stats() : false;
}, null, { timeout: 30000 }).then((h) => h.jsonValue()).catch(() => null);

out.contextState = await page.evaluate(() => globalThis.game?.systems?.get('audio')?.ac?.state ?? 'none');

// Fire a monster kill and confirm the clip goes live.
out.kill = await page.evaluate(async () => {
  const g = globalThis.game, a = g.systems.get('audio');
  g.events.emit('combat:kill', { target: { kind: 'blob', pos: { x: 0, y: 1, z: 0 } }, point: null });
  await new Promise((r) => setTimeout(r, 60));
  return a.voice.stats().live;
});

// Rapid multi-kill: the retrigger guard must stop copies stacking.
out.multiKill = await page.evaluate(async () => {
  const g = globalThis.game, a = g.systems.get('audio');
  for (let i = 0; i < 5; i++) g.events.emit('combat:kill', { target: { kind: 'blob' }, point: null });
  await new Promise((r) => setTimeout(r, 60));
  return a.voice.stats().live;
});

// Player death: must start the death line and cut the kill line.
out.death = await page.evaluate(async () => {
  const g = globalThis.game, a = g.systems.get('audio');
  g.events.emit('player:died', {});
  await new Promise((r) => setTimeout(r, 300));
  return a.voice.stats().live;
});

// Restart must silence it.
out.afterRestart = await page.evaluate(async () => {
  const g = globalThis.game, a = g.systems.get('audio');
  g.events.emit('game:restart', {});
  await new Promise((r) => setTimeout(r, 400));
  return a.voice.stats().live;
});

// --- voice volume setting -------------------------------------------------
out.voiceSetting = await page.evaluate(async () => {
  const g = globalThis.game, a = g.systems.get('audio');
  document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', bubbles: true }));
  dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', bubbles: true }));
  await new Promise((r) => setTimeout(r, 350));

  const row = document.querySelector('#ui-root .row[data-k="voiceGain"]');
  if (!row) return { found: false };
  const input = row.querySelector('input[type=range]');

  const before = { bus: a.voiceBus?.gain.value, cfg: g.ctx?.config?.audio?.voiceGain };
  input.value = '30';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 500));

  let stored = null;
  try { stored = JSON.parse(localStorage.getItem('stickfight.audio.v1') || 'null'); } catch {}

  return {
    found: true,
    label: row.querySelector('.cap')?.textContent,
    before,
    afterBus: +(a.voiceBus?.gain.value ?? -1).toFixed(3),
    afterCfg: g.ctx?.config?.audio?.voiceGain,
    output: row.querySelector('output')?.textContent,
    persisted: stored?.voiceGain,
    // sfx must NOT have moved — the whole point of a separate bus
    sfxUnchanged: +(a.sfxBus?.gain.value ?? -1).toFixed(3),
  };
});

await browser.close();
server.kill('SIGTERM');

const vs = out.voiceSetting ?? {};
const voicePass =
  vs.found === true &&
  Math.abs((vs.afterBus ?? 1) - 0.30) < 0.03 &&
  vs.afterCfg === 0.30 &&
  vs.persisted === 0.30 &&
  Math.abs((vs.sfxUnchanged ?? 0) - 0.9) < 0.02;

const pass = voicePass &&
  out.loaded?.loaded === 2 &&
  out.kill?.includes('monster_kill') &&
  out.multiKill?.length === 1 &&
  out.death?.includes('player_death') &&
  out.afterRestart?.length === 0 &&
  out.errors.length === 0;

console.log(JSON.stringify(out, null, 2));
console.log(pass ? '\nPASS' : '\nFAIL');
process.exit(pass ? 0 : 1);
