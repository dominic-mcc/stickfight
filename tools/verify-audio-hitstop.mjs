/**
 * "I hit a monster and the sound disappeared until I alt-tabbed."
 *
 * Mechanism: #updateHitstop lowpasses the music to 620Hz, ducks foley to 0.06
 * and bends the pitch down while a hit freezes the frame, then restores all
 * three on unfreeze. If ANY exception reached the update's catch while frozen,
 * #updateFailed latched, the restore branch became unreachable (it lives in the
 * method that was just disabled), and the mix stayed muffled and ducked for the
 * rest of the session. The watchdog that should have helped was itself inside
 * the disabled path.
 *
 * This injects that exact failure and checks the mix comes back on its own.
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
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));

await page.goto(`${BASE}/?debug`, { waitUntil: 'load', timeout: 60000 });
await page.waitForFunction(() => !!globalThis.game, null, { timeout: 60000 });
await dismissMenu(page);
await page.mouse.click(640, 360);
await page.waitForTimeout(1500);

const diag = () => page.evaluate(() => globalThis.game.systems.get('audio').diagnostics());

const out = { pageErrors };
out.healthy = await diag();

// Control: a plain hitstop with no fault MUST visibly clamp the mix. Without
// this, "filter is open during the fault" proves nothing — it would look
// identical if the freeze had simply never applied.
await page.evaluate(() => globalThis.game.events.emit('combat:hitstop', { duration: 0.9 }));
await page.waitForTimeout(180);
out.duringNormalFreeze = await diag();
await page.waitForTimeout(1400);
out.afterNormalFreeze = await diag();

// Freeze the mix the way a landed hit does, then blow up the update while it is
// frozen — exactly the state that used to be unrecoverable.
out.injected = await page.evaluate(() => {
  const g = globalThis.game;
  const a = g.systems.get('audio');
  // Hitstop first: the engine scales time, and audio's #updateHitstop reacts to
  // that by applying the 620Hz lowpass and the foley duck.
  g.events.emit('combat:hitstop', { duration: 0.7 });
  // Then break something the audio update calls EVERY frame, after the freeze
  // has been applied. music.schedule() is the last call in the try block, so
  // the freeze is definitely in place when this throws.
  const orig = a.music.schedule.bind(a.music);
  a.music.schedule = () => { throw new Error('injected fault during hitstop'); };
  setTimeout(() => { a.music.schedule = orig; }, 900);
  return { ok: true, patched: true };
});

await page.waitForTimeout(350);
out.duringFault = await diag();

// Give the retry window time to elapse (retryT = 1.5s * failCount).
await page.waitForTimeout(4200);
out.afterRecovery = await diag();

// And confirm audio actually makes sound again.
out.audible = await page.evaluate(async () => {
  const a = globalThis.game.systems.get('audio');
  const an = a.ac.createAnalyser();
  an.fftSize = 2048;
  a.master.connect(an);
  const buf = new Float32Array(an.fftSize);
  const i = globalThis.game.input;
  let peak = 0;
  for (let k = 0; k < 24; k++) {
    if (k % 8 === 0) {
      i.setAction('attack', true);
      setTimeout(() => i.setAction('attack', false), 45);
    }
    await new Promise((r) => setTimeout(r, 120));
    an.getFloatTimeDomainData(buf);
    let s = 0;
    for (let j = 0; j < buf.length; j++) s += buf[j] * buf[j];
    peak = Math.max(peak, Math.sqrt(s / buf.length));
  }
  return +peak.toFixed(5);
});

await browser.close();

const h = out.healthy, f = out.duringFault, r = out.afterRecovery;
const c = out.duringNormalFreeze, cAfter = out.afterNormalFreeze;
const pass =
  h.updateFailed === false &&
  // the freeze really does clamp the mix ...
  c.frozen === true && c.musicFilterHz < 2000 && c.foleyDuck < 0.5 &&
  // ... and a normal unfreeze restores it
  cAfter.frozen === false && cAfter.musicFilterHz > 15000 && cAfter.foleyDuck > 0.8 &&
  f.updateFailed === true &&                       // the fault really landed
  f.musicFilterHz > 15000 &&                       // graph was neutralised, not stranded at 620Hz
  f.foleyDuck > 0.8 &&                             // and un-ducked
  r.updateFailed === false &&                      // it retried instead of giving up
  r.state === 'running' &&
  out.audible > 0.002 &&                           // and it is genuinely audible
  pageErrors.length === 0;

console.log(JSON.stringify(out, null, 2));
console.log(pass ? '\nPASS — a fault during hitstop no longer kills the mix' : '\nFAIL');
process.exit(pass ? 0 : 1);
