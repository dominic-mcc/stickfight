/**
 * Measures how long the game takes to become playable, cold vs reloaded.
 *
 *   node tools/measure-boot.mjs --url http://localhost:5173
 */
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const BASE = argv.indexOf('--url') >= 0 ? argv[argv.indexOf('--url') + 1] : 'http://localhost:5173';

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

const phases = async () => page.evaluate(() => {
  const nav = performance.getEntriesByType('navigation')[0] || {};
  const res = performance.getEntriesByType('resource');
  const big = res
    .filter((r) => /\.(glb|webp|mp3|js)$/.test(r.name))
    .map((r) => ({
      file: r.name.split('/').pop(),
      ms: +r.duration.toFixed(0),
      kb: +((r.transferSize || r.encodedBodySize || 0) / 1024).toFixed(0),
      cached: (r.transferSize || 0) === 0 && (r.encodedBodySize || 0) > 0,
    }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 8);
  return {
    domContentLoaded: +(nav.domContentLoadedEventEnd || 0).toFixed(0),
    loadEvent: +(nav.loadEventEnd || 0).toFixed(0),
    resources: big,
  };
});

const run = async (label, navigate) => {
  const t0 = Date.now();
  await navigate();
  await page.waitForFunction(() => !!globalThis.game, null, { timeout: 90000 });
await dismissMenu(page);
  const tEngine = Date.now() - t0;
  // playable == the render loop is actually advancing frames
  await page.waitForFunction(() => (globalThis.game?.clock?.frame ?? 0) > 30, null, { timeout: 90000 });
  const tPlayable = Date.now() - t0;
  const p = await phases();
  console.log(`\n=== ${label} ===`);
  console.log(`  window.game ready : ${tEngine} ms`);
  console.log(`  30 frames drawn   : ${tPlayable} ms   <- time to actually playable`);
  console.log(`  DOMContentLoaded  : ${p.domContentLoaded} ms`);
  console.log('  slowest resources :');
  for (const r of p.resources) {
    console.log(`      ${r.file.padEnd(28)} ${String(r.ms).padStart(6)} ms  ${String(r.kb).padStart(6)} KB${r.cached ? '  (cached)' : ''}`);
  }
  return tPlayable;
};

const cold = await run('COLD LOAD (empty cache)', () =>
  page.goto(`${BASE}/?debug`, { waitUntil: 'load', timeout: 90000 }));

const reload = await run('location.reload() — what "Try again" does', () =>
  page.evaluate(() => location.reload()).then(() => page.waitForLoadState('load')));

const manual = await run('page.reload() — what the browser button does', () =>
  page.reload({ waitUntil: 'load', timeout: 90000 }));

console.log('\n--- summary ---');
console.log(`  cold                 ${cold} ms`);
console.log(`  location.reload()    ${reload} ms   (restart button)`);
console.log(`  browser reload       ${manual} ms   (F5)`);
console.log(`  difference           ${Math.abs(reload - manual)} ms`);

await browser.close();
