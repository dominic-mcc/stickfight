/**
 * The main menu must gate the run, not merely decorate it.
 *
 * Checks: the menu opens over a drawn frame, the engine is genuinely stopped
 * behind it, exactly one panel is visible at a time, settings write through to
 * audio and persist, Enter starts, and the run actually begins afterwards.
 *
 * The one-panel check exists because the first version showed all four at once:
 * the hidden attribute sets display:none in the UA sheet, and the author rule
 * display:flex silently beat it.
 */
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const BASE = arg('url', 'http://localhost:5173');

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=metal'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto(`${BASE}/?debug`, { waitUntil: 'load', timeout: 60000 });
await page.waitForFunction(() => !!globalThis.game, null, { timeout: 60000 });
await page.waitForTimeout(2600);

const out = { errors };

out.opens = await page.evaluate(() => !!document.querySelector('#ui-root .mm')?.classList.contains('on'));

// Engine must be stopped: frames must not advance while the menu is up.
out.engineStopped = await page.evaluate(() => new Promise((r) => {
  const f0 = globalThis.game.clock.frame;
  setTimeout(() => r(globalThis.game.clock.frame === f0), 420);
}));

const visible = () => page.evaluate(() => [...document.querySelectorAll('#ui-root .mm-view')]
  .filter((v) => v.getBoundingClientRect().height > 0).map((v) => v.dataset.v));

out.panels = {};
out.panels.briefing = await visible();
for (const v of ['controls', 'settings', 'about']) {
  await page.click(`#ui-root .mm-tab[data-v="${v}"]`);
  await page.waitForTimeout(260);
  out.panels[v] = await visible();
}

// Settings write through and persist.
await page.click('#ui-root .mm-tab[data-v="settings"]');
await page.waitForTimeout(220);
out.settings = await page.evaluate(async () => {
  const g = globalThis.game;
  const a = g.systems.get('audio');
  const row = document.querySelector('#ui-root .mm .row[data-k="musicGain"]');
  const input = row.querySelector('input');
  input.value = '25';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 400));
  let stored = null;
  try { stored = JSON.parse(localStorage.getItem('stickfight.audio.v1') || 'null'); } catch {}
  return {
    cfg: g.ctx?.config?.audio?.musicGain,
    bus: a.musicBus ? +a.musicBus.gain.value.toFixed(3) : null,
    persisted: stored?.musicGain,
    output: row.querySelector('output').textContent,
  };
});

out.quality = await page.evaluate(async () => {
  document.querySelector('#ui-root .mm-q[data-q="medium"]').click();
  await new Promise((r) => setTimeout(r, 200));
  let q = null;
  try { q = localStorage.getItem('stickfight.quality.v1'); } catch {}
  return { stored: q, on: document.querySelector('#ui-root .mm-q.on')?.dataset.q };
});

// Enter starts the run.
await page.keyboard.press('Enter');
await page.waitForTimeout(900);
out.afterStart = {
  menuGone: await page.evaluate(() => !document.querySelector('#ui-root .mm')?.classList.contains('on')),
  running: await page.evaluate(() => new Promise((r) => {
    const f0 = globalThis.game.clock.frame;
    setTimeout(() => r(globalThis.game.clock.frame - f0 > 5), 380);
  })),
};

// And the run really progresses.
await page.waitForTimeout(4200);
out.runStarted = await page.evaluate(() => globalThis.game.systems.get('ai').waves.wave >= 1);

await browser.close();

const onePanel = Object.values(out.panels).every((v) => v.length === 1);
const pass =
  out.opens === true &&
  out.engineStopped === true &&
  onePanel &&
  out.settings.cfg === 0.25 && Math.abs(out.settings.bus - 0.25) < 0.02 &&
  out.settings.persisted === 0.25 && out.settings.output === '25%' &&
  out.quality.stored === 'medium' && out.quality.on === 'medium' &&
  out.afterStart.menuGone === true && out.afterStart.running === true &&
  out.runStarted === true &&
  errors.length === 0;

console.log(JSON.stringify(out, null, 2));
console.log(pass ? '\nPASS — the menu gates and starts the run' : '\nFAIL');
process.exit(pass ? 0 : 1);
