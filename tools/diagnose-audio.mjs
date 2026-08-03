/**
 * Hunts "the sound disappears while playing".
 *
 * Taps an AnalyserNode onto the master bus, drives sustained combat, and samples
 * the actual output level alongside every gain node and the compressor's
 * reduction — so if audio dies we can see WHICH stage killed it rather than
 * guessing between a suspended context, a stuck duck, voice-pool starvation and
 * limiter lockup.
 *
 *   node tools/diagnose-audio.mjs --url http://localhost:5173 --seconds 70
 */
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const BASE = arg('url', 'http://localhost:5173');
const SECONDS = Number(arg('seconds', 70));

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
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`PAGEERROR: ${e.message}`));

await page.goto(`${BASE}/?debug`, { waitUntil: 'load', timeout: 60000 });
await page.waitForFunction(() => !!globalThis.game, null, { timeout: 60000 });
await dismissMenu(page);
await page.mouse.click(640, 360);          // real gesture, boots the context
await page.waitForTimeout(1200);

// Tap the master bus and start a driver that keeps the player swinging.
const armed = await page.evaluate(() => {
  const a = globalThis.game.systems.get('audio');
  if (!a?.ac || !a.master) return { ok: false, why: 'no audio context' };

  const an = a.ac.createAnalyser();
  an.fftSize = 2048;
  a.master.connect(an);                    // tap, not a re-route
  const buf = new Float32Array(an.fftSize);
  globalThis.__probe = { an, buf, samples: [] };

  // Keep attacking forever; the AI supplies monsters and damage.
  globalThis.__drive = setInterval(() => {
    const inp = globalThis.game.input;
    inp.setAction('attack', true);
    setTimeout(() => inp.setAction('attack', false), 40);
  }, 420);
  return { ok: true };
});
if (!armed.ok) { console.log('ABORT:', armed.why); await browser.close(); process.exit(1); }

const sample = async () => page.evaluate(() => {
  const g = globalThis.game, a = g.systems.get('audio'), p = globalThis.__probe;
  p.an.getFloatTimeDomainData(p.buf);
  let sum = 0;
  for (let i = 0; i < p.buf.length; i++) sum += p.buf[i] * p.buf[i];
  const rms = Math.sqrt(sum / p.buf.length);
  const gv = (n) => (n?.gain ? +n.gain.value.toFixed(3) : null);
  return {
    t: +g.clock.elapsed.toFixed(1),
    rms: +rms.toFixed(5),
    state: a.ac.state,
    master: gv(a.master), sfx: gv(a.sfxBus), music: gv(a.musicBus),
    musicDuck: gv(a.musicDuck), foleyDuck: gv(a.foleyDuck), voice: gv(a.voiceBus),
    reduction: a.limiter?.reduction != null ? +a.limiter.reduction.toFixed(2) : null,
    monsters: g.systems.get('ai')?.monsters?.length ?? -1,
    dead: !!g.systems.get('combat')?.isDead,
  };
});

const rows = [];
for (let i = 0; i < SECONDS; i++) {
  rows.push(await sample());
  await page.waitForTimeout(1000);
}
await page.evaluate(() => clearInterval(globalThis.__drive));

console.log('   t     rms    state    master  sfx   music  mDuck fDuck voice  redux  mons dead');
for (const r of rows) {
  console.log(
    `${String(r.t).padStart(5)} ${String(r.rms).padStart(8)}  ${r.state.padEnd(8)}` +
    ` ${String(r.master).padStart(5)} ${String(r.sfx).padStart(5)} ${String(r.music).padStart(6)}` +
    ` ${String(r.musicDuck).padStart(5)} ${String(r.foleyDuck).padStart(5)} ${String(r.voice).padStart(5)}` +
    ` ${String(r.reduction).padStart(6)} ${String(r.monsters).padStart(4)} ${r.dead ? 'DEAD' : ''}`
  );
}

const loud = rows.filter((r) => r.rms > 0.002).length;
const firstQuiet = rows.findIndex((r, i) => i > 5 && r.rms <= 0.0005);
console.log(`\naudible samples: ${loud}/${rows.length}`);
console.log(firstQuiet >= 0
  ? `WENT SILENT at t=${rows[firstQuiet].t}s -> ${JSON.stringify(rows[firstQuiet])}`
  : 'never went silent');
console.log('console errors:', errors.length, errors.slice(0, 3));

await browser.close();
