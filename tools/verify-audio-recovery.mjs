/**
 * Reproduces "the sound disappears while playing" and proves it now self-heals.
 *
 * The failure: the ONLY resume path was the visibilitychange handler, and the
 * boot gesture handler disarms after the first press. So a context suspended by
 * anything else (OS audio focus, device change, window throttling) stayed
 * suspended forever, and alt-tabbing away and back was the only cure.
 *
 * Here we suspend it directly — standing in for whatever the OS did — and check
 * the audio comes back WITHOUT any visibility change.
 */
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const BASE = arg('url', 'http://localhost:5173');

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
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

// --break disables the watchdog, to confirm this test actually detects the bug.
if (argv.includes('--break')) await page.addInitScript(() => { globalThis.__NO_WATCHDOG = true; });
await page.goto(`${BASE}/?debug`, { waitUntil: 'load', timeout: 60000 });
await page.waitForFunction(() => !!globalThis.game, null, { timeout: 60000 });
await dismissMenu(page);
await page.mouse.click(640, 360);
await page.waitForTimeout(1500);

await page.evaluate(() => {
  const a = globalThis.game.systems.get('audio');
  const an = a.ac.createAnalyser();
  an.fftSize = 2048;
  a.master.connect(an);
  globalThis.__p = { an, buf: new Float32Array(an.fftSize) };
  globalThis.__drive = setInterval(() => {
    const i = globalThis.game.input;
    i.setAction('attack', true);
    setTimeout(() => i.setAction('attack', false), 40);
  }, 400);
});

const probe = async () => page.evaluate(() => {
  const a = globalThis.game.systems.get('audio'), p = globalThis.__p;
  p.an.getFloatTimeDomainData(p.buf);
  let s = 0;
  for (let i = 0; i < p.buf.length; i++) s += p.buf[i] * p.buf[i];
  return { state: a.ac.state, rms: +Math.sqrt(s / p.buf.length).toFixed(5) };
});

const peak = async (ms) => {
  let best = { state: '?', rms: 0 };
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const r = await probe();
    if (r.rms > best.rms) best = r;
    await page.waitForTimeout(120);
  }
  return best;
};

const out = {};
out.before = await peak(2500);

// The failure, injected: exactly what the OS does to us. Await the suspend and
// read the state in the same evaluate — the watchdog ticks twice a second, so
// probing over a round trip races it and can miss the suspended window.
out.whileSuspended = await page.evaluate(async () => {
  const a = globalThis.game.systems.get('audio');
  await a.ac.suspend();
  return { state: a.ac.state, resumedAlready: false };
});

// No tab switch, no visibilitychange — the watchdog must handle it alone.
out.after2s = await peak(2500);
out.after5s = await peak(2500);

await page.evaluate(() => clearInterval(globalThis.__drive));
await browser.close();

const pass =
  out.before.rms > 0.002 &&
  out.whileSuspended.state === 'suspended' &&
  out.after5s.state === 'running' &&
  out.after5s.rms > 0.002 &&
  errors.length === 0;

console.log(JSON.stringify({ ...out, errors }, null, 2));
console.log(pass
  ? '\nPASS — audio self-recovered with no visibility change'
  : '\nFAIL — audio did not come back on its own');
process.exit(pass ? 0 : 1);
